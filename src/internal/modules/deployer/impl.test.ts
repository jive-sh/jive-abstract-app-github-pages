import { afterAll, describe, expect, test as buntest } from "bun:test";
import { BunFileSystem } from "@effect/platform-bun";
import { Array as Arr, Duration, Effect, Fiber, Layer, Option, Redacted, Result, Schema, pipe } from "effect";
import { TestClock } from "effect/testing";
import { effunct, type EffectGen } from "effective-modules";
import { OSPlatform, OSPlatformImpl, type PipelineContext } from "jive-abstract-library";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { AppGithubPagesModules, appGithubPagesModules } from "../index";
import { makeOrganizationSitesLayer, OrganizationSitesImpl } from "../organization-sites/impl";
import type { PagesDeployGrant, SitePublication } from "../organization-sites/interface";
import { PackageImpl } from "../package/impl";
import { PagesBranchPublisherImpl, makePagesBranchPublisherLayer } from "../pages-branch-publisher/impl";
import type { PublishBranchInput } from "../pages-branch-publisher/interface";
import { SiteImpl } from "../site/impl";
import { PackageJsonSchema, type PackageJson } from "../../public/manifest";
import { BUILD_POLL_INTERVAL, BUILD_TIMEOUT, DeployerImpl } from "./impl";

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
        deploy: {
          verb: "Deploy to",
          branches: { main: ["Production"] },
          previews: false,
          sequentially: true,
        },
        runsOnPullRequests: true,
        runsOn: "ubuntu-latest",
        requiredSecrets: [],
      },
      "app-github-pages": {
        buildScript: "build",
        outputDir: "dist",
        domain: "docs.jive.sh",
      },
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

const SITE_FILES_LIST = [".nojekyll", "CNAME", "index.html"] as const;
const PUBLISHED = "c0ffee0000000000000000000000000000000000";
const DEPLOY_KEY = Redacted.make("-----BEGIN OPENSSH PRIVATE KEY-----\nTEST_DEPLOY_KEY_1234567890\n-----END OPENSSH PRIVATE KEY-----\n");
const GRANT: PagesDeployGrant = {
  connection: "github:conn-1",
  maybeConnectorRef: Option.some("github.default"),
  deployKey: DEPLOY_KEY,
  repository: "jive-sh/docs",
  branch: "gh-pages",
  expiresAt: 1798304547817,
};

interface Scenario {
  readonly environment: string;
  readonly issueDeployKey: Result.Result<PagesDeployGrant, string>;
  readonly publishBranch: Result.Result<string, string>;
  readonly publications: Arr.NonEmptyReadonlyArray<SitePublication>;
}

const SERVED_AT_ONCE: Scenario = {
  environment: "Production",
  issueDeployKey: Result.succeed(GRANT),
  publishBranch: Result.succeed(PUBLISHED),
  publications: [{ status: "served" }],
};

interface Call {
  readonly method: string;
  readonly input: object;
}

const fakeOsLayer = Layer.effect(
  OSPlatform,
  Effect.gen(function* () {
    const real = yield* OSPlatform;
    return Object.assign(Object.create(real), {
      *readEnv() {
        return Option.none();
      },
    });
  }),
).pipe(Layer.provide(OSPlatformImpl.Layer));

function deployWith(scenario: Scenario) {
  const calls: Array<Call> = [];
  const record = (method: string, input: object) =>
    Effect.sync(() => {
      calls.push({ method, input });
    });
  let publications = scenario.publications;
  const layers = Layer.mergeAll(
    fakeOsLayer,
    PackageImpl.mockLayer({
      *load(): EffectGen<PackageJson, string> {
        return yield* packageJson;
      },
    }),
    SiteImpl.mockLayer({
      *check() {
        yield* record("checkSite", {});
      },
      *files() {
        yield* record("files", {});
        return SITE_FILES_LIST;
      },
    }),
    OrganizationSitesImpl.mockLayer({
      *issueDeployKey(input: { readonly organization: string; readonly repository: string }): EffectGen<PagesDeployGrant, string> {
        yield* record("issueDeployKey", input);
        return yield* Effect.fromResult(scenario.issueDeployKey);
      },
      *publication(input: {
        readonly organization: string;
        readonly maybeConnectorRef: Option.Option<string>;
        readonly repository: string;
        readonly revision: string;
      }): EffectGen<SitePublication, string> {
        yield* record("publication", {
          organization: input.organization,
          connector: Option.getOrElse(input.maybeConnectorRef, () => ""),
          repository: input.repository,
          revision: input.revision,
        });
        const [answer, ...later] = publications;
        if (Arr.isReadonlyArrayNonEmpty(later)) publications = later;
        return answer;
      },
    }),
    PagesBranchPublisherImpl.mockLayer({
      *publish(input: PublishBranchInput): EffectGen<string, string> {
        yield* record("publishBranch", {
          outputDir: input.outputDir,
          files: input.files,
          repository: input.repository,
          branch: input.branch,
          sourceBranch: input.sourceBranch,
          deployKeyMatches: input.deployKey === DEPLOY_KEY,
          message: input.message,
        });
        return yield* Effect.fromResult(scenario.publishBranch);
      },
    }),
  );
  const deploy = pipe(
    Effect.result(
      effunct(function* (): EffectGen<void, string, AppGithubPagesModules.Deployer> {
        yield* (yield* appGithubPagesModules.Deployer).deploy({
          environment: scenario.environment,
          context,
        });
      })(),
    ),
    Effect.provide(pipe(DeployerImpl.Layer, Layer.provide(layers))),
  );
  return pipe(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(deploy);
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
  test("issues a deploy key via jive org, pushes the built site to gh-pages, then waits until GitHub Pages serves the commit", function* () {
    const { result, calls } = yield* deployWith({
      ...SERVED_AT_ONCE,
      publications: [{ status: "building" }, { status: "building" }, { status: "served" }],
    });
    expect(result._tag).toBe("Success");
    expect(calls).toEqual([
      { method: "checkSite", input: {} },
      { method: "files", input: {} },
      { method: "issueDeployKey", input: { organization: "jive-sh", repository: "jive-sh/docs" } },
      {
        method: "publishBranch",
        input: {
          outputDir: "dist",
          files: SITE_FILES_LIST,
          repository: "jive-sh/docs",
          branch: "gh-pages",
          sourceBranch: "main",
          deployKeyMatches: true,
          message: "Deploy jive-sh/docs@1a2b3c4d5e6f708192a3b4c5d6e7f80912345678 to Production",
        },
      },
      { method: "publication", input: { organization: "jive-sh", connector: "github.default", repository: "jive-sh/docs", revision: PUBLISHED } },
      { method: "publication", input: { organization: "jive-sh", connector: "github.default", repository: "jive-sh/docs", revision: PUBLISHED } },
      { method: "publication", input: { organization: "jive-sh", connector: "github.default", repository: "jive-sh/docs", revision: PUBLISHED } },
    ]);
  });

  test("waits for nothing more once the pushed commit is served", function* () {
    const { result, calls } = yield* deployWith(SERVED_AT_ONCE);
    expect(result._tag).toBe("Success");
    expect(methods(calls)).toEqual(["checkSite", "files", "issueDeployKey", "publishBranch", "publication"]);
  });

  test("fails with GitHub's reason when the build fails", function* () {
    const { result } = yield* deployWith({
      ...SERVED_AT_ONCE,
      publications: [{ status: "building" }, { status: "failed", reason: "Page build failed." }],
    });
    expect(result).toEqual(
      expect.objectContaining({
        _tag: "Failure",
        failure: `GitHub Pages could not build ${PUBLISHED}: Page build failed.`,
      }),
    );
  });

  test("fails after the timeout when the build never finishes", function* () {
    const { result, calls } = yield* deployWith({
      ...SERVED_AT_ONCE,
      publications: [{ status: "building" }],
    });
    expect(result).toEqual(
      expect.objectContaining({
        _tag: "Failure",
        failure: `GitHub Pages had not finished building ${PUBLISHED} after 10m`,
      }),
    );
    expect(methods(calls).filter((method) => method === "publication").length).toBe(
      Duration.toMillis(BUILD_TIMEOUT) / Duration.toMillis(BUILD_POLL_INTERVAL) + 1,
    );
  });

  test("pushes nothing when the organization's server refuses deploy key issuance", function* () {
    const { result, calls } = yield* deployWith({
      ...SERVED_AT_ONCE,
      issueDeployKey: Result.fail("jive-sh's server refused issuing a GitHub Pages deploy key: a pull_request run may not publish"),
    });
    expect(result).toEqual(
      expect.objectContaining({
        _tag: "Failure",
        failure: "jive-sh's server refused issuing a GitHub Pages deploy key: a pull_request run may not publish",
      }),
    );
    expect(methods(calls)).toEqual(["checkSite", "files", "issueDeployKey"]);
  });

  test("polls nothing when pushing to gh-pages fails", function* () {
    const { result, calls } = yield* deployWith({
      ...SERVED_AT_ONCE,
      publishBranch: Result.fail("Failed to push gh-pages to jive-sh/docs (git exited with code 1)"),
    });
    expect(result).toEqual(
      expect.objectContaining({
        _tag: "Failure",
        failure: "Failed to push gh-pages to jive-sh/docs (git exited with code 1)",
      }),
    );
    expect(methods(calls)).toEqual(["checkSite", "files", "issueDeployKey", "publishBranch"]);
  });

  test("refuses an environment the package does not deploy, before touching anything", function* () {
    const { result, calls } = yield* deployWith({
      ...SERVED_AT_ONCE,
      environment: "Staging",
    });
    expect(result).toEqual(
      expect.objectContaining({
        _tag: "Failure",
        failure: '"Staging" is not the environment this package deploys its site to ("Production")',
      }),
    );
    expect(calls).toEqual([]);
  });
});

describe("deploy end-to-end integration", () => {
  const scratch = resolve(import.meta.dir, "../../../../node_modules/.cache/deployer-e2e-test");
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));

  test("runs real Site, OrganizationSites CLI orchestration, and git bare-repo push end-to-end and polls sites.publication with the real commit SHA", function* () {
    rmSync(scratch, { recursive: true, force: true });
    const siteDir = join(scratch, "dist");
    const bareRepo = join(scratch, "docs.git");
    const tempRoot = join(scratch, "temp");
    mkdirSync(siteDir, { recursive: true });
    mkdirSync(bareRepo, { recursive: true });
    mkdirSync(tempRoot, { recursive: true });
    writeFileSync(join(siteDir, "index.html"), "<!doctype html><h1>E2E Docs</h1>");
    writeFileSync(join(siteDir, ".nojekyll"), "");
    writeFileSync(join(siteDir, "CNAME"), "docs.jive.sh\n");

    const initProc = Bun.spawn(["git", "init", "--bare", "--quiet", "--initial-branch=main"], { cwd: bareRepo, stdout: "pipe", stderr: "pipe" });
    expect(yield* Effect.promise(() => initProc.exited)).toBe(0);

    const observedCommands: Array<ReadonlyArray<string>> = [];
    let pollCount = 0;

    const e2ePackage = yield* packageJson;
    const e2ePackageWithSite: PackageJson = {
      ...e2ePackage,
      jive: {
        ...e2ePackage.jive,
        "app-github-pages": {
          ...e2ePackage.jive["app-github-pages"],
          outputDir: siteDir,
        },
      },
    };

    const e2eLayer = pipe(
      DeployerImpl.Layer,
      Layer.provide(
        Layer.mergeAll(
          fakeOsLayer,
          PackageImpl.mockLayer({
            *load(): EffectGen<PackageJson, string> {
              return e2ePackageWithSite;
            },
          }),
          SiteImpl.Layer,
          makeOrganizationSitesLayer(async (request) => {
            observedCommands.push(request.command);
            if (request.command.includes("issue")) {
              return {
                exitCode: 0,
                stdout: JSON.stringify({
                  status: "issued",
                  connection: "github:conn-e2e",
                  ref: "github.default",
                  variables: {
                    GITHUB_PAGES_DEPLOY_KEY: Redacted.value(DEPLOY_KEY),
                    GITHUB_PAGES_REPOSITORY: "jive-sh/docs",
                    GITHUB_PAGES_BRANCH: "gh-pages",
                  },
                  expiresAt: 1798304547817,
                }),
                stderr: "",
                timedOut: false,
              };
            }
            pollCount += 1;
            return {
              exitCode: 0,
              stdout: JSON.stringify(pollCount === 1 ? { status: "building" } : { status: "served" }),
              stderr: "",
              timedOut: false,
            };
          }),
          makePagesBranchPublisherLayer({
            remoteUrlOf: () => Result.succeed(`file://${bareRepo}`),
            maybeTempRoot: Option.some(tempRoot),
          }),
        ),
      ),
      Layer.provide(fakeOsLayer),
      Layer.provide(BunFileSystem.layer),
    );

    const deployEffect = pipe(
      Effect.result(
        effunct(function* (): EffectGen<void, string, AppGithubPagesModules.Deployer> {
          yield* (yield* appGithubPagesModules.Deployer).deploy({
            environment: "Production",
            context,
          });
        })(),
      ),
      Effect.provide(e2eLayer),
    );

    const result = yield* pipe(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(deployEffect);
        for (let attempt = 0; attempt < 40 && pollCount === 0; attempt += 1) {
          yield* Effect.promise(() => Bun.sleep(25));
        }
        yield* TestClock.adjust(BUILD_POLL_INTERVAL);
        return yield* Fiber.join(fiber);
      }),
      Effect.provide(TestClock.layer()),
    );

    if (result._tag !== "Success") throw new Error(result.failure);

    const headProc = Bun.spawn(["git", "rev-parse", "refs/heads/gh-pages"], {
      cwd: bareRepo,
      stdout: "pipe",
      stderr: "pipe",
    });
    const realSha = (yield* Effect.promise(() => new Response(headProc.stdout).text())).trim();
    expect(realSha).toMatch(/^[0-9a-f]{40}$/);

    expect(observedCommands).toEqual([
      ["bunx", "@jive-sh/jive", "org", "jive-sh", "issue", "static-site-host.site", "publish", "--instance", "jive-sh/docs"],
      [
        "bunx",
        "@jive-sh/jive",
        "org",
        "jive-sh",
        "on",
        "static-site-host.site",
        "publication",
        "--connector",
        "github.default",
        "--id",
        "jive-sh/docs",
        "--revision",
        realSha,
      ],
      [
        "bunx",
        "@jive-sh/jive",
        "org",
        "jive-sh",
        "on",
        "static-site-host.site",
        "publication",
        "--connector",
        "github.default",
        "--id",
        "jive-sh/docs",
        "--revision",
        realSha,
      ],
    ]);
    expect(readdirSync(tempRoot)).toEqual([]);
  });
});
