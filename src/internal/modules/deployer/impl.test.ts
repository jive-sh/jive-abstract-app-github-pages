import { afterAll, describe, expect, test as buntest } from "bun:test";
import { BunFileSystem } from "@effect/platform-bun";
import { Array as Arr, Duration, Effect, Fiber, Layer, Option, Redacted, Result, Schema, pipe } from "effect";
import { FetchHttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { effunct, type EffectGen } from "effective-modules";
import { OSPlatformImpl, type PipelineContext } from "jive-abstract-library";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { GithubActionsIdTokenImpl } from "../github-actions-id-token/impl";
import type { IdTokenRequest } from "../github-actions-id-token/interface";
import { AppGithubPagesModules, appGithubPagesModules } from "../index";
import { OrganizationDirectoryImpl } from "../organization-directory/impl";
import type { OrganizationServer } from "../organization-directory/interface";
import { CONNECTOR_ROUTES, OrganizationSitesImpl } from "../organization-sites/impl";
import type { PagesDeployGrant, SitePublication } from "../organization-sites/interface";
import { PackageImpl } from "../package/impl";
import { PagesBranchPublisherImpl, makePagesBranchPublisherLayer } from "../pages-branch-publisher/impl";
import type { PublishBranchInput } from "../pages-branch-publisher/interface";
import { SiteImpl } from "../site/impl";
import { PackageJsonSchema, type PackageJson } from "../../public/manifest";
import { BUILD_POLL_INTERVAL, BUILD_TIMEOUT, DeployerImpl } from "./impl";

/**
 * DeployerImpl tested both against fake modules with a TestClock (checking orchestration order, polling, failures,
 * and timeout) and end-to-end against a local bare Git repository + loopback HTTP organization server.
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

const idTokenRequest: IdTokenRequest = {
  url: "https://token.example/request",
  token: Redacted.make("request-token"),
};
const SITE_FILES_LIST = [".nojekyll", "CNAME", "index.html"] as const;
const PUBLISHED = "c0ffee0000000000000000000000000000000000";
const SERVER: OrganizationServer = {
  organization: "jive-sh",
  url: "https://jive-sh-org.convex.cloud",
};
const DEPLOY_KEY = Redacted.make("-----BEGIN OPENSSH PRIVATE KEY-----\nTEST_DEPLOY_KEY_1234567890\n-----END OPENSSH PRIVATE KEY-----\n");
const GRANT: PagesDeployGrant = {
  connection: "github:conn-1",
  module: "sites",
  deployKey: DEPLOY_KEY,
  repository: "jive-sh/docs",
  branch: "gh-pages",
  expiresAt: 1798304547817,
};

interface Scenario {
  readonly environment: string;
  readonly serverOf: Result.Result<OrganizationServer, string>;
  readonly issueDeployKey: Result.Result<PagesDeployGrant, string>;
  readonly publishBranch: Result.Result<string, string>;
  readonly publications: Arr.NonEmptyReadonlyArray<SitePublication>;
}

const SERVED_AT_ONCE: Scenario = {
  environment: "Production",
  serverOf: Result.succeed(SERVER),
  issueDeployKey: Result.succeed(GRANT),
  publishBranch: Result.succeed(PUBLISHED),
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
      *files() {
        yield* record("files", {});
        return SITE_FILES_LIST;
      },
    }),
    OrganizationDirectoryImpl.mockLayer({
      *serverOf(input: { readonly organization: string; readonly idTokenRequest: IdTokenRequest }): EffectGen<OrganizationServer, string> {
        yield* record("serverOf", {
          organization: input.organization,
          idTokenRequest: input.idTokenRequest === idTokenRequest,
        });
        return yield* Effect.fromResult(scenario.serverOf);
      },
    }),
    OrganizationSitesImpl.mockLayer({
      *issueDeployKey(input: {
        readonly server: OrganizationServer;
        readonly idTokenRequest: IdTokenRequest;
        readonly repository: string;
      }): EffectGen<PagesDeployGrant, string> {
        yield* record("issueDeployKey", {
          server: input.server,
          repository: input.repository,
          idTokenRequest: input.idTokenRequest === idTokenRequest,
        });
        return yield* Effect.fromResult(scenario.issueDeployKey);
      },
      *publication(input: {
        readonly server: OrganizationServer;
        readonly idTokenRequest: IdTokenRequest;
        readonly connection: string;
        readonly module: string;
        readonly repository: string;
        readonly revision: string;
      }): EffectGen<SitePublication, string> {
        yield* record("publication", {
          connection: input.connection,
          module: input.module,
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
          idTokenRequest,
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
  test("issues a deploy key, pushes the built site to gh-pages, then waits until GitHub Pages serves the commit", function* () {
    const { result, calls } = yield* deployWith({
      ...SERVED_AT_ONCE,
      publications: [{ status: "building" }, { status: "building" }, { status: "served" }],
    });
    expect(result._tag).toBe("Success");
    expect(calls).toEqual([
      { method: "checkSite", input: {} },
      { method: "files", input: {} },
      {
        method: "serverOf",
        input: { organization: "jive-sh", idTokenRequest: true },
      },
      {
        method: "issueDeployKey",
        input: {
          server: SERVER,
          repository: "jive-sh/docs",
          idTokenRequest: true,
        },
      },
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
      {
        method: "publication",
        input: {
          connection: "github:conn-1",
          module: "sites",
          repository: "jive-sh/docs",
          revision: PUBLISHED,
        },
      },
      {
        method: "publication",
        input: {
          connection: "github:conn-1",
          module: "sites",
          repository: "jive-sh/docs",
          revision: PUBLISHED,
        },
      },
      {
        method: "publication",
        input: {
          connection: "github:conn-1",
          module: "sites",
          repository: "jive-sh/docs",
          revision: PUBLISHED,
        },
      },
    ]);
  });

  test("waits for nothing more once the pushed commit is served", function* () {
    const { result, calls } = yield* deployWith(SERVED_AT_ONCE);
    expect(result._tag).toBe("Success");
    expect(methods(calls)).toEqual(["checkSite", "files", "serverOf", "issueDeployKey", "publishBranch", "publication"]);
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

  test("requests no deploy key when Jive answers no server for the organization", function* () {
    const { result, calls } = yield* deployWith({
      ...SERVED_AT_ONCE,
      serverOf: Result.fail("Jive answers no server of the organization jive-sh to this job"),
    });
    expect(result).toEqual(
      expect.objectContaining({
        _tag: "Failure",
        failure: "Jive answers no server of the organization jive-sh to this job",
      }),
    );
    expect(methods(calls)).toEqual(["checkSite", "files", "serverOf"]);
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
    expect(methods(calls)).toEqual(["checkSite", "files", "serverOf", "issueDeployKey"]);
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
    expect(methods(calls)).toEqual(["checkSite", "files", "serverOf", "issueDeployKey", "publishBranch"]);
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

  test("runs real Site, OrganizationSites HTTP, and git bare-repo push end-to-end and polls sites.publication with the real commit SHA", function* () {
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

    const actionsOrigin = "https://jive-sh-org.convex.site";
    const observedCalls: Array<{
      readonly path: string;
      readonly body: unknown;
    }> = [];
    let pollCount = 0;

    const httpServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/id-token") {
          const audience = Option.getOrElse(Option.fromNullOr(url.searchParams.get("audience")), () => "");
          return Response.json({ value: `oidc-for:${audience}` });
        }
        const body = await request.json();
        observedCalls.push({ path: url.pathname, body });
        if (url.pathname === CONNECTOR_ROUTES.discover) {
          return Response.json({
            status: "discovered",
            connectors: [
              {
                providers: [
                  {
                    provider: "static-site-host",
                    resourceTypes: [{ name: "site", module: "sites" }],
                  },
                ],
                connections: [
                  {
                    connectionId: "github:conn-e2e",
                    enabled: [{ provider: "static-site-host", resourceType: "site" }],
                  },
                ],
              },
            ],
            defaults: {
              "static-site-host": { connectionId: "github:conn-e2e" },
            },
            bindings: [],
          });
        }
        if (url.pathname === CONNECTOR_ROUTES.issue) {
          return Response.json({
            status: "issued",
            variables: {
              GITHUB_PAGES_DEPLOY_KEY: Redacted.value(DEPLOY_KEY),
              GITHUB_PAGES_REPOSITORY: "jive-sh/docs",
              GITHUB_PAGES_BRANCH: "gh-pages",
            },
            expiresAt: 1798304547817,
          });
        }
        if (url.pathname === CONNECTOR_ROUTES.call) {
          pollCount += 1;
          return Response.json(pollCount === 1 ? { status: "building" } : { status: "served" });
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      const base = httpServer.url.origin;
      const loopbackFetch = Object.assign(
        (...[input, ...init]: Parameters<typeof fetch>) => {
          const url = new URL(String(input));
          if (url.origin === actionsOrigin) return fetch(new URL(url.pathname + url.search, base), ...init);
          if (url.origin === base) return fetch(url, ...init);
          throw new Error(`Unexpected request origin ${url.origin}`);
        },
        { preconnect: fetch.preconnect },
      );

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
            PackageImpl.mockLayer({
              *load(): EffectGen<PackageJson, string> {
                return e2ePackageWithSite;
              },
            }),
            OrganizationDirectoryImpl.mockLayer({
              *serverOf(): EffectGen<OrganizationServer, string> {
                return SERVER;
              },
            }),
            SiteImpl.Layer,
            pipe(OrganizationSitesImpl.Layer, Layer.provide(GithubActionsIdTokenImpl.Layer)),
            makePagesBranchPublisherLayer({
              remoteUrlOf: () => Result.succeed(`file://${bareRepo}`),
              maybeTempRoot: Option.some(tempRoot),
            }),
          ),
        ),
        Layer.provide(OSPlatformImpl.Layer),
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(BunFileSystem.layer),
        Layer.provide(Layer.succeed(FetchHttpClient.Fetch, loopbackFetch)),
      );

      const deployEffect = pipe(
        Effect.result(
          effunct(function* (): EffectGen<void, string, AppGithubPagesModules.Deployer> {
            yield* (yield* appGithubPagesModules.Deployer).deploy({
              environment: "Production",
              context,
              idTokenRequest: {
                url: `${base}/id-token`,
                token: Redacted.make("request-token"),
              },
            });
          })(),
        ),
        Effect.provide(e2eLayer),
      );

      const result = yield* pipe(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(deployEffect);
          // Give async git + HTTP calls time to reach the poll sleep, then advance TestClock past one poll interval.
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

      expect(observedCalls).toEqual([
        { path: CONNECTOR_ROUTES.discover, body: {} },
        {
          path: CONNECTOR_ROUTES.issue,
          body: {
            connection: "github:conn-e2e",
            grant: {
              resourceType: "site",
              instance: "jive-sh/docs",
              permission: "publish",
            },
          },
        },
        {
          path: CONNECTOR_ROUTES.call,
          body: {
            connection: "github:conn-e2e",
            module: "sites",
            function: "publication",
            args: { id: "jive-sh/docs", revision: realSha },
          },
        },
        {
          path: CONNECTOR_ROUTES.call,
          body: {
            connection: "github:conn-e2e",
            module: "sites",
            function: "publication",
            args: { id: "jive-sh/docs", revision: realSha },
          },
        },
      ]);
      expect(readdirSync(tempRoot)).toEqual([]);
    } finally {
      httpServer.stop(true);
    }
  });
});
