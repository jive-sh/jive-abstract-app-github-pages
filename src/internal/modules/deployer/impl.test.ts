import { describe, expect, test as buntest } from "bun:test";
import { Duration, Effect, Fiber, Layer, Redacted, Schema, pipe } from "effect";
import { TestClock } from "effect/testing";
import { effunct, type EffectGen } from "effective-modules";
import type { PipelineContext } from "jive-abstract-library";
import { AppGithubPagesModules, appGithubPagesModules } from "../index";
import { JiveSitesImpl } from "../jive-sites/impl";
import type { PipelineSession, SitePublication } from "../jive-sites/interface";
import { PackageImpl } from "../package/impl";
import { SiteArchiveImpl } from "../site-archive/impl";
import type { PackedSite } from "../site-archive/interface";
import { SiteImpl } from "../site/impl";
import { PackageJsonSchema, type PackageJson } from "../../public/manifest";
import { BUILD_POLL_INTERVAL, BUILD_TIMEOUT, DeployerImpl } from "./impl";

/**
 * DeployerImpl against fake modules: the order of its calls, what each carries, and how each answer Jive can give ends
 * the deploy. The clock is a test clock, so waiting for a build takes no time.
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

const REVISION = "c0ffee0000000000000000000000000000000000";
const archive = new Uint8Array([31, 139, 8]);

type Step = "checkSite" | "pack" | "signIn" | "upload" | "publish";

interface Scenario {
  readonly environment?: string;
  /** The step that fails, with "<step> failed". */
  readonly failing?: Step;
  /** What each call to publication answers, in order; the last answer repeats. */
  readonly publications?: ReadonlyArray<SitePublication>;
}

function deployWith(scenario: Scenario = {}) {
  const calls: Array<{ readonly method: string; readonly input?: unknown }> = [];
  const publications = scenario.publications ?? [{ status: "served" }];
  let asked = 0;
  function* step<A>(method: Step, answer: A, input?: unknown): EffectGen<A, string> {
    calls.push(input === undefined ? { method } : { method, input });
    if (scenario.failing === method) return yield* Effect.fail(`${method} failed`);
    return answer;
  }
  const tokenOf = ({ sessionToken }: PipelineSession) => Redacted.value(sessionToken);
  const layers = Layer.mergeAll(
    PackageImpl.mockLayer({ *load(): EffectGen<PackageJson, string> { return packageJson; } }),
    SiteImpl.mockLayer({ *check(): EffectGen<void, string> { yield* step("checkSite", undefined); } }),
    SiteArchiveImpl.mockLayer({ *pack(siteDir: string): EffectGen<PackedSite, string> { return yield* step("pack", { archive, files: 3 }, siteDir); } }),
    JiveSitesImpl.mockLayer({
      *signIn(): EffectGen<PipelineSession, string> { return yield* step("signIn", { sessionToken: Redacted.make("jive_session") }); },
      *upload(input): EffectGen<string, string> { return yield* step("upload", "archive-1", { token: tokenOf(input.session), archive: input.archive }); },
      *publish(input): EffectGen<string, string> { return yield* step("publish", REVISION, { token: tokenOf(input.session), archiveId: input.archiveId, message: input.message }); },
      *publication(input): EffectGen<SitePublication, string> {
        calls.push({ method: "publication", input: { token: tokenOf(input.session), revision: input.revision } });
        const answer = publications[Math.min(asked, publications.length - 1)]!;
        asked += 1;
        return answer;
      },
    }),
  );
  const deploy = pipe(
    Effect.result(effunct(function* (): EffectGen<void, string, AppGithubPagesModules.Deployer> {
      yield* (yield* appGithubPagesModules.Deployer).deploy({ environment: scenario.environment ?? "Production", context });
    })()),
    Effect.provide(pipe(DeployerImpl.Layer, Layer.provide(layers))),
  );
  return pipe(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(deploy);
      // Past the timeout in poll-sized steps, so a deploy that waits ends however many polls it makes.
      for (let poll = 0; poll <= Duration.toMillis(BUILD_TIMEOUT) / Duration.toMillis(BUILD_POLL_INTERVAL) + 1; poll += 1) {
        yield* TestClock.adjust(BUILD_POLL_INTERVAL);
      }
      return { result: yield* Fiber.join(fiber), calls };
    }),
    Effect.provide(TestClock.layer()),
  );
}

const methods = (calls: ReadonlyArray<{ readonly method: string }>) => calls.map(({ method }) => method);
const STEPS: ReadonlyArray<Step> = ["checkSite", "pack", "signIn", "upload", "publish"];

describe("deploy", () => {
  test("packs the checked site, hands it to Jive in one session, and waits until it is served", function* () {
    const { result, calls } = yield* deployWith({ publications: [{ status: "building" }, { status: "building" }, { status: "served" }] });
    expect(result._tag).toBe("Success");
    expect(methods(calls)).toEqual([...STEPS, "publication", "publication", "publication"]);
    expect(calls.slice(1, 6)).toEqual([
      { method: "pack", input: "dist" },
      { method: "signIn" },
      { method: "upload", input: { token: "jive_session", archive } },
      { method: "publish", input: { token: "jive_session", archiveId: "archive-1", message: "Deploy jive-sh/docs@1a2b3c4d5e6f708192a3b4c5d6e7f80912345678 to Production" } },
      { method: "publication", input: { token: "jive_session", revision: REVISION } },
    ]);
  });

  for (const [index, failing] of STEPS.entries()) {
    test(`ends with the reason when ${failing} fails, going no further`, function* () {
      const { result, calls } = yield* deployWith({ failing });
      expect(result).toEqual(expect.objectContaining({ _tag: "Failure", failure: `${failing} failed` }));
      expect(methods(calls)).toEqual(STEPS.slice(0, index + 1));
    });
  }

  test("fails with GitHub's reason when the build fails", function* () {
    const { result } = yield* deployWith({ publications: [{ status: "building" }, { status: "failed", reason: "Page build failed." }] });
    expect(result).toEqual(expect.objectContaining({ _tag: "Failure", failure: `GitHub Pages could not build ${REVISION}: Page build failed.` }));
  });

  test("fails after the timeout when the build never finishes", function* () {
    const { result, calls } = yield* deployWith({ publications: [{ status: "building" }] });
    expect(result._tag === "Failure" ? result.failure : "").toContain(`GitHub Pages had not built ${REVISION} after 10m`);
    expect(methods(calls).filter((method) => method === "publication")).toHaveLength(121);
  });

  test("refuses an environment the package does not deploy, before touching anything", function* () {
    const { result, calls } = yield* deployWith({ environment: "Staging" });
    expect(result).toEqual(expect.objectContaining({ _tag: "Failure", failure: '"Staging" is not the environment this package deploys its site to ("Production")' }));
    expect(calls).toEqual([]);
  });
});
