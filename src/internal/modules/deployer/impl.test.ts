import { describe, expect, test as buntest } from "bun:test";
import { Duration, Effect, Fiber, Layer, Redacted, Schema, pipe } from "effect";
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

function test(name: string, body: () => EffectGen<void, any, never>) {
  buntest(name, async () => { await Effect.runPromise(effunct(body)()); });
}

const packageJson: PackageJson = Schema.decodeUnknownSync(PackageJsonSchema)({
  $schema: "./package.schema.json",
  name: "@jive-sh/docs",
  version: "0.1.0",
  license: "MIT",
  scripts: {
    ...Object.fromEntries(["get-config", "build", "audit", "deploy:plan", "upload-artifacts", "deploy"].map((hook) => [`jive:cicd:${hook}`, `jive-app-github-pages cicd ${hook}`])),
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
});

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
  readonly environment?: string;
  readonly directory?: { readonly refusal: string };
  readonly publish?: { readonly refusal: string };
  /** What each call to publication answers, in order; the last answer repeats. */
  readonly publications: ReadonlyArray<SitePublication>;
}

interface Call {
  readonly method: string;
  readonly input?: unknown;
}

function deployWith(scenario: Scenario) {
  const calls: Array<Call> = [];
  let publicationIndex = 0;
  const layers = Layer.mergeAll(
    PackageImpl.mockLayer({ *load(): EffectGen<PackageJson, string> { return packageJson; } }),
    SiteImpl.mockLayer({
      *check() { calls.push({ method: "checkSite" }); },
      *archive() { calls.push({ method: "archive" }); return ARCHIVE; },
    }),
    OrganizationDirectoryImpl.mockLayer({
      *serverOf(input: { readonly organization: string; readonly idTokenRequest: IdTokenRequest }): EffectGen<OrganizationServer, string> {
        calls.push({ method: "serverOf", input: { organization: input.organization, idTokenRequest: input.idTokenRequest === idTokenRequest } });
        if (scenario.directory !== undefined) return yield* Effect.fail(scenario.directory.refusal);
        return SERVER;
      },
    }),
    OrganizationSitesImpl.mockLayer({
      *publish(input: { readonly server: OrganizationServer; readonly idTokenRequest: IdTokenRequest; readonly archive: Uint8Array; readonly message: string }): EffectGen<string, string> {
        calls.push({ method: "publish", input: { server: input.server, archive: input.archive === ARCHIVE, message: input.message, idTokenRequest: input.idTokenRequest === idTokenRequest } });
        if (scenario.publish !== undefined) return yield* Effect.fail(scenario.publish.refusal);
        return PUBLISHED;
      },
      *publication(input: { readonly server: OrganizationServer; readonly idTokenRequest: IdTokenRequest; readonly revision: string }): EffectGen<SitePublication, string> {
        calls.push({ method: "publication", input: { revision: input.revision } });
        const answer = scenario.publications[Math.min(publicationIndex, scenario.publications.length - 1)]!;
        publicationIndex += 1;
        return answer;
      },
    }),
  );
  const deploy = pipe(
    Effect.result(effunct(function* (): EffectGen<void, string, AppGithubPagesModules.Deployer> {
      yield* (yield* appGithubPagesModules.Deployer).deploy({ environment: scenario.environment ?? "Production", context, idTokenRequest });
    })()),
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
    const { result, calls } = yield* deployWith({ publications: [{ status: "building" }, { status: "building" }, { status: "served" }] });
    expect(result._tag).toBe("Success");
    expect(methods(calls)).toEqual(["checkSite", "archive", "serverOf", "publish", "publication", "publication", "publication"]);
    expect(calls[2]!.input).toEqual({ organization: "jive-sh", idTokenRequest: true });
    expect(calls[3]!.input).toEqual({
      server: SERVER,
      archive: true,
      message: "Deploy jive-sh/docs@1a2b3c4d5e6f708192a3b4c5d6e7f80912345678 to Production",
      idTokenRequest: true,
    });
    expect(calls.slice(4).map(({ input }) => input)).toEqual([{ revision: PUBLISHED }, { revision: PUBLISHED }, { revision: PUBLISHED }]);
  });

  test("waits for nothing more once the published commit is served", function* () {
    const { result, calls } = yield* deployWith({ publications: [{ status: "served" }] });
    expect(result._tag).toBe("Success");
    expect(methods(calls)).toEqual(["checkSite", "archive", "serverOf", "publish", "publication"]);
  });

  test("fails with GitHub's reason when the build fails", function* () {
    const { result } = yield* deployWith({ publications: [{ status: "building" }, { status: "failed", reason: "Page build failed." }] });
    expect(result).toEqual(expect.objectContaining({ _tag: "Failure", failure: `GitHub Pages could not build ${PUBLISHED}: Page build failed.` }));
  });

  test("fails after the timeout when the build never finishes", function* () {
    const { result, calls } = yield* deployWith({ publications: [{ status: "building" }] });
    expect(result).toEqual(expect.objectContaining({ _tag: "Failure", failure: `GitHub Pages had not finished building ${PUBLISHED} after 10m` }));
    expect(methods(calls).filter((method) => method === "publication").length).toBe(Duration.toMillis(BUILD_TIMEOUT) / Duration.toMillis(BUILD_POLL_INTERVAL) + 1);
  });

  test("publishes nothing when Jive answers no server for the organization", function* () {
    const { result, calls } = yield* deployWith({ directory: { refusal: "Jive answers no server of the organization jive-sh to this job" }, publications: [{ status: "served" }] });
    expect(result).toEqual(expect.objectContaining({ _tag: "Failure", failure: "Jive answers no server of the organization jive-sh to this job" }));
    expect(methods(calls)).toEqual(["checkSite", "archive", "serverOf"]);
  });

  test("asks nothing more when the organization's server refuses the publish", function* () {
    const { result, calls } = yield* deployWith({ publish: { refusal: "jive-sh's server refused publishing the site: a pull_request run may not publish" }, publications: [{ status: "served" }] });
    expect(result).toEqual(expect.objectContaining({ _tag: "Failure", failure: "jive-sh's server refused publishing the site: a pull_request run may not publish" }));
    expect(methods(calls)).toEqual(["checkSite", "archive", "serverOf", "publish"]);
  });

  test("refuses an environment the package does not deploy, before touching anything", function* () {
    const { result, calls } = yield* deployWith({ environment: "Staging", publications: [{ status: "served" }] });
    expect(result).toEqual(expect.objectContaining({ _tag: "Failure", failure: '"Staging" is not the environment this package deploys its site to ("Production")' }));
    expect(calls).toEqual([]);
  });
});
