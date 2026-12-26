import { describe, expect, test as buntest } from "bun:test";
import { Array as Arr, Duration, Effect, Fiber, Layer, Redacted, Result, Schema, pipe } from "effect";
import { TestClock } from "effect/testing";
import { effunct, type EffectGen } from "effective-modules";
import type { PipelineContext } from "jive-abstract-library";
import type { IdTokenRequest } from "../github-actions-id-token/interface";
import { AppGithubPagesModules, appGithubPagesModules } from "../index";
import { OrganizationDirectoryImpl } from "../organization-directory/impl";
import type { OrganizationServer } from "../organization-directory/interface";
import { OrganizationSitesImpl } from "../organization-sites/impl";
import type { SitePublication } from "../organization-sites/interface";
import { PackageImpl } from "../package/impl";
import { SiteImpl } from "../site/impl";
import { PackageJsonSchema, type PackageJson } from "../../public/manifest";
import { BUILD_POLL_INTERVAL, BUILD_TIMEOUT, DeployerImpl } from "./impl";

/**
 * DeployerImpl against fake modules: the order of its calls to the site, Jive's directory and the organization's
 * server, and how each answer ends the deploy. The clock is a test clock, so waiting for a build takes no time.
 */

function test(name: string, body: () => EffectGen<void, unknown, never>) {
  buntest(name, async () => {
    await Effect.runPromise(effunct(body)());
  });
}

const packageJson = Effect.orDie(
  Schema.decodeUnknownEffect(PackageJsonSchema)({
    $schema: "./package.schema.json",
    name: "@jive-sh/docs",
    version: "0.1.0",
    license: "MIT",
    scripts: {
      ...Object.fromEntries(
        ["get-config", "build", "audit", "deploy:plan", "upload-artifacts", "deploy"].map((hook) => [
          `jive:cicd:${hook}`,
          `jive-app-github-pages cicd ${hook}`,
        ]),
      ),
      build: "astro build",
    },
    jive: {
      cicd: {
        deploy: { verb: "Deploy to", branches: { main: ["Production"] }, previews: false, sequentially: true },
        runsOnPullRequests: true,
        runsOn: "ubuntu-latest",
        requiredSecrets: [],
      },
      "app-github-pages": { buildScript: "build", outputDir: "dist", domain: "docs.jive.sh" },
    },
  }),
);

const context: PipelineContext = {
  provider: "Github",
  repository: { owner: "jive-sh", name: "docs" },
  sourceBranch: "main",
  sourceCommitSha: "1a2b3c4d5e6f708192a3b4c5d6e7f80912345678",
  event: { type: "COMMIT" },
};

const idTokenRequest: IdTokenRequest = { url: "https://token.example/request", token: Redacted.make("request-token") };
const ARCHIVE = new Uint8Array([31, 139, 8, 0]);
const PUBLISHED = "c0ffee0000000000000000000000000000000000";
const SERVER: OrganizationServer = { organization: "jive-sh", url: "https://jive-sh-org.convex.cloud" };

interface Scenario {
  readonly environment: string;
  /** What Jive's directory answers, or why it refuses. */
  readonly serverOf: Result.Result<OrganizationServer, string>;
  /** The commit the organization's server publishes, or why it refuses. */
  readonly publish: Result.Result<string, string>;
  /** What each call to publication answers, in order; the last answer repeats. */
  readonly publications: Arr.NonEmptyReadonlyArray<SitePublication>;
}

/** A deploy nothing refuses, which each test changes in the one way it is about. */
const SERVED_AT_ONCE: Scenario = {
  environment: "Production",
  serverOf: Result.succeed(SERVER),
  publish: Result.succeed(PUBLISHED),
  publications: [{ status: "served" }],
};

interface Call {
  readonly method: string;
  readonly input: object;
}

function deployWith(scenario: Scenario) {
  const calls: Array<Call> = [];
  const record = (method: string, input: object) =>
    Effect.sync(() => {
      calls.push({ method, input });
    });
  let publications = scenario.publications;
  const layers = Layer.mergeAll(
    PackageImpl.mockLayer({
      *load(): EffectGen<PackageJson, string> {
        return yield* packageJson;
      },
    }),
    SiteImpl.mockLayer({
      *check() {
        yield* record("checkSite", {});
      },
      *archive() {
        yield* record("archive", {});
        return ARCHIVE;
      },
    }),
    OrganizationDirectoryImpl.mockLayer({
      *serverOf(input: { readonly organization: string; readonly idTokenRequest: IdTokenRequest }): EffectGen<OrganizationServer, string> {
        yield* record("serverOf", { organization: input.organization, idTokenRequest: input.idTokenRequest === idTokenRequest });
        return yield* Effect.fromResult(scenario.serverOf);
      },
    }),
    OrganizationSitesImpl.mockLayer({
      *publish(input: {
        readonly server: OrganizationServer;
        readonly idTokenRequest: IdTokenRequest;
        readonly archive: Uint8Array;
        readonly message: string;
      }): EffectGen<string, string> {
        yield* record("publish", {
          server: input.server,
          archive: input.archive === ARCHIVE,
          message: input.message,
          idTokenRequest: input.idTokenRequest === idTokenRequest,
        });
        return yield* Effect.fromResult(scenario.publish);
      },
      *publication(input: {
        readonly server: OrganizationServer;
        readonly idTokenRequest: IdTokenRequest;
        readonly revision: string;
      }): EffectGen<SitePublication, string> {
        yield* record("publication", { revision: input.revision });
        const [answer, ...later] = publications;
        if (Arr.isReadonlyArrayNonEmpty(later)) publications = later;
        return answer;
      },
    }),
  );
  const deploy = pipe(
    Effect.result(
      effunct(function* (): EffectGen<void, string, AppGithubPagesModules.Deployer> {
        yield* (yield* appGithubPagesModules.Deployer).deploy({ environment: scenario.environment, context, idTokenRequest });
      })(),
    ),
    Effect.provide(pipe(DeployerImpl.Layer, Layer.provide(layers))),
  );
  return pipe(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(deploy);
      // Past the timeout in poll-sized steps, so a deploy that waits ends however many polls it makes.
      for (let step = 0; step <= Duration.toMillis(BUILD_TIMEOUT) / Duration.toMillis(BUILD_POLL_INTERVAL) + 1; step += 1) {
        yield* TestClock.adjust(BUILD_POLL_INTERVAL);
      }
      return { result: yield* Fiber.join(fiber), calls };
    }),
    Effect.provide(TestClock.layer()),
  );
}

const methods = (calls: ReadonlyArray<Call>) => calls.map(({ method }) => method);

describe("deploy", () => {
  test("has the repository owner's organization publish the archived site, then waits until GitHub Pages serves the commit", function* () {
    const { result, calls } = yield* deployWith({ ...SERVED_AT_ONCE, publications: [{ status: "building" }, { status: "building" }, { status: "served" }] });
    expect(result._tag).toBe("Success");
    expect(calls).toEqual([
      { method: "checkSite", input: {} },
      { method: "archive", input: {} },
      { method: "serverOf", input: { organization: "jive-sh", idTokenRequest: true } },
      {
        method: "publish",
        input: {
          server: SERVER,
          archive: true,
          message: "Deploy jive-sh/docs@1a2b3c4d5e6f708192a3b4c5d6e7f80912345678 to Production",
          idTokenRequest: true,
        },
      },
      { method: "publication", input: { revision: PUBLISHED } },
      { method: "publication", input: { revision: PUBLISHED } },
      { method: "publication", input: { revision: PUBLISHED } },
    ]);
  });

  test("waits for nothing more once the published commit is served", function* () {
    const { result, calls } = yield* deployWith(SERVED_AT_ONCE);
    expect(result._tag).toBe("Success");
    expect(methods(calls)).toEqual(["checkSite", "archive", "serverOf", "publish", "publication"]);
  });

  test("fails with GitHub's reason when the build fails", function* () {
    const { result } = yield* deployWith({ ...SERVED_AT_ONCE, publications: [{ status: "building" }, { status: "failed", reason: "Page build failed." }] });
    expect(result).toEqual(expect.objectContaining({ _tag: "Failure", failure: `GitHub Pages could not build ${PUBLISHED}: Page build failed.` }));
  });

  test("fails after the timeout when the build never finishes", function* () {
    const { result, calls } = yield* deployWith({ ...SERVED_AT_ONCE, publications: [{ status: "building" }] });
    expect(result).toEqual(expect.objectContaining({ _tag: "Failure", failure: `GitHub Pages had not finished building ${PUBLISHED} after 10m` }));
    expect(methods(calls).filter((method) => method === "publication").length).toBe(
      Duration.toMillis(BUILD_TIMEOUT) / Duration.toMillis(BUILD_POLL_INTERVAL) + 1,
    );
  });

  test("publishes nothing when Jive answers no server for the organization", function* () {
    const { result, calls } = yield* deployWith({ ...SERVED_AT_ONCE, serverOf: Result.fail("Jive answers no server of the organization jive-sh to this job") });
    expect(result).toEqual(expect.objectContaining({ _tag: "Failure", failure: "Jive answers no server of the organization jive-sh to this job" }));
    expect(methods(calls)).toEqual(["checkSite", "archive", "serverOf"]);
  });

  test("asks nothing more when the organization's server refuses the publish", function* () {
    const { result, calls } = yield* deployWith({
      ...SERVED_AT_ONCE,
      publish: Result.fail("jive-sh's server refused publishing the site: a pull_request run may not publish"),
    });
    expect(result).toEqual(
      expect.objectContaining({ _tag: "Failure", failure: "jive-sh's server refused publishing the site: a pull_request run may not publish" }),
    );
    expect(methods(calls)).toEqual(["checkSite", "archive", "serverOf", "publish"]);
  });

  test("refuses an environment the package does not deploy, before touching anything", function* () {
    const { result, calls } = yield* deployWith({ ...SERVED_AT_ONCE, environment: "Staging" });
    expect(result).toEqual(
      expect.objectContaining({ _tag: "Failure", failure: '"Staging" is not the environment this package deploys its site to ("Production")' }),
    );
    expect(calls).toEqual([]);
  });
});
