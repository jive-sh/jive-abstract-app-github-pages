import { describe, expect, test as buntest } from "bun:test";
import { Array as Arr, Duration, Effect, Fiber, Layer, Option, Result, Schema, pipe } from "effect";
import { TestClock } from "effect/testing";
import { effunct, type EffectGen } from "effective-modules";
import type { PipelineContext } from "jive-abstract-library";
import { siteFileLimits } from "jive-resource-provider-static-site-host";
import { gitBlobSha } from "../../common/git-blob";
import { PackageJsonSchema, type PackageJson } from "../../public/manifest";
import { AppGithubPagesModules, appGithubPagesModules } from "../index";
import { PackageImpl } from "../package/impl";
import { SiteImpl } from "../site/impl";
import type { BuiltFile } from "../site/interface";
import { StaticSiteHostImpl } from "../static-site-host/impl";
import type { SiteAddress, SiteBlob, SitePublication } from "../static-site-host/interface";
import { BUILD_POLL_INTERVAL, BUILD_TIMEOUT, DeployerImpl, stagingBatches } from "./impl";

/**
 * DeployerImpl against fake modules and a test clock: what it reads, which files it stages in how many calls, what it
 * publishes, and how it waits for GitHub Pages, and that every failure stops it where it happens.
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
  repository: { owner: "Jive-sh", name: "docs" },
  sourceBranch: "main",
  sourceCommitSha: "1a2b3c4d5e6f708192a3b4c5d6e7f80912345678",
  event: { type: "COMMIT" },
};
const ADDRESS: SiteAddress = { organization: "jive-sh", site: "Jive-sh/docs" };
const REVISION = "c0ffee0000000000000000000000000000000000";
const HEAD = "1111111111111111111111111111111111111111";

/** A built site: each file's path and text. */
type Built = Readonly<Record<string, string | Uint8Array>>;
const SITE: Built = { ".nojekyll": "", CNAME: "docs.jive.sh\n", "index.html": "<h1>docs</h1>", "_astro/app.js": "console.log(1)" };
const bytesOf = (value: string | Uint8Array): Uint8Array => (typeof value === "string" ? new TextEncoder().encode(value) : value);
const blobsOf = (built: Built): ReadonlyArray<SiteBlob> => Object.entries(built).map(([path, value]) => ({ path, sha: gitBlobSha(bytesOf(value)) }));

interface Scenario {
  readonly environment: string;
  readonly built: Built;
  readonly published: Result.Result<{ readonly maybeHead: Option.Option<string>; readonly files: ReadonlyArray<SiteBlob> }, string>;
  readonly stage: (files: ReadonlyArray<{ readonly path: string }>) => Result.Result<void, string>;
  readonly publish: Result.Result<string, string>;
  readonly publications: Arr.NonEmptyReadonlyArray<SitePublication>;
}

const FIRST_DEPLOY: Scenario = {
  environment: "Production",
  built: SITE,
  published: Result.succeed({ maybeHead: Option.none(), files: [] }),
  stage: () => Result.void,
  publish: Result.succeed(REVISION),
  publications: [{ status: "served" }],
};

type Call =
  | { readonly method: "check" | "blobs" }
  | { readonly method: "publishedFiles"; readonly site: SiteAddress }
  | { readonly method: "stageFiles"; readonly site: SiteAddress; readonly paths: ReadonlyArray<string>; readonly bytesMatch: boolean }
  | {
      readonly method: "publish";
      readonly site: SiteAddress;
      readonly files: ReadonlyArray<SiteBlob>;
      readonly message: string;
      readonly maybeExpectedHead: Option.Option<string>;
    }
  | { readonly method: "publication"; readonly site: SiteAddress; readonly revision: string };

function deployWith(scenario: Scenario) {
  const calls: Array<Call> = [];
  const record = (call: Call) =>
    Effect.sync(() => {
      calls.push(call);
    });
  let publications = scenario.publications;
  const built: ReadonlyArray<BuiltFile> = Object.entries(scenario.built).map(([path, value]) => ({
    path,
    sha: gitBlobSha(bytesOf(value)),
    size: bytesOf(value).byteLength,
  }));
  const layers = Layer.mergeAll(
    PackageImpl.mockLayer({
      *load(): EffectGen<PackageJson, string> {
        return yield* packageJson;
      },
    }),
    SiteImpl.mockLayer({
      *check() {
        yield* record({ method: "check" });
      },
      *blobs(): EffectGen<ReadonlyArray<BuiltFile>, string> {
        yield* record({ method: "blobs" });
        return built;
      },
      *contents(_config, path: string): EffectGen<Uint8Array, string> {
        return bytesOf(Option.getOrThrow(Option.fromUndefinedOr(scenario.built[path])));
      },
    }),
    StaticSiteHostImpl.mockLayer({
      *publishedFiles(site: SiteAddress) {
        yield* record({ method: "publishedFiles", site });
        return yield* Effect.fromResult(scenario.published);
      },
      *stageFiles(site: SiteAddress, files: ReadonlyArray<{ readonly path: string; readonly bytes: Uint8Array }>) {
        const bytesMatch = files.every(
          ({ path, bytes }) => gitBlobSha(bytes) === gitBlobSha(bytesOf(Option.getOrThrow(Option.fromUndefinedOr(scenario.built[path])))),
        );
        yield* record({ method: "stageFiles", site, paths: files.map(({ path }) => path), bytesMatch });
        return yield* Effect.fromResult(scenario.stage(files));
      },
      *publish(
        site: SiteAddress,
        input: { readonly files: ReadonlyArray<SiteBlob>; readonly message: string; readonly maybeExpectedHead: Option.Option<string> },
      ) {
        yield* record({ method: "publish", site, ...input });
        return yield* Effect.fromResult(scenario.publish);
      },
      *publication(site: SiteAddress, revision: string): EffectGen<SitePublication, string> {
        yield* record({ method: "publication", site, revision });
        const [answer, ...later] = publications;
        if (Arr.isReadonlyArrayNonEmpty(later)) publications = later;
        return answer;
      },
    }),
  );
  const deploy = pipe(
    Effect.result(
      effunct(function* (): EffectGen<void, string, AppGithubPagesModules.Deployer> {
        yield* (yield* appGithubPagesModules.Deployer).deploy({ environment: scenario.environment, context });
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
const staged = (calls: ReadonlyArray<Call>) => calls.flatMap((call) => (call.method === "stageFiles" ? [call.paths] : []));

describe("deploy", () => {
  test("a first deploy stages every file, publishes the whole site on nothing, and waits until GitHub Pages serves it", function* () {
    const { result, calls } = yield* deployWith({ ...FIRST_DEPLOY, publications: [{ status: "building" }, { status: "building" }, { status: "served" }] });
    expect(result).toEqual(Result.void);
    expect(calls).toEqual([
      { method: "check" },
      { method: "blobs" },
      { method: "publishedFiles", site: ADDRESS },
      { method: "stageFiles", site: ADDRESS, paths: Object.keys(SITE), bytesMatch: true },
      {
        method: "publish",
        site: ADDRESS,
        files: blobsOf(SITE),
        message: "Deploy Jive-sh/docs@1a2b3c4d5e6f708192a3b4c5d6e7f80912345678 to Production",
        maybeExpectedHead: Option.none(),
      },
      { method: "publication", site: ADDRESS, revision: REVISION },
      { method: "publication", site: ADDRESS, revision: REVISION },
      { method: "publication", site: ADDRESS, revision: REVISION },
    ]);
  });

  test("a later deploy stages only the contents the site doesn't serve, once each, and publishes on the head it read", function* () {
    const built = { ...SITE, "index.html": "<h1>new</h1>", "copy.html": "<h1>new</h1>", "same.js": "console.log(1)" };
    const { result, calls } = yield* deployWith({
      ...FIRST_DEPLOY,
      built,
      published: Result.succeed({ maybeHead: Option.some(HEAD), files: blobsOf({ ...SITE, "gone.html": "gone" }) }),
    });
    expect(result).toEqual(Result.void);
    expect(staged(calls)).toEqual([["index.html"]]);
    expect(Option.getOrThrow(Arr.findFirst(calls, ({ method }) => method === "publish"))).toMatchObject({
      files: blobsOf(built),
      maybeExpectedHead: Option.some(HEAD),
    });
  });

  test("a site the host already serves byte for byte stages nothing and publishes it again", function* () {
    const { result, calls } = yield* deployWith({ ...FIRST_DEPLOY, published: Result.succeed({ maybeHead: Option.some(HEAD), files: blobsOf(SITE) }) });
    expect(result).toEqual(Result.void);
    expect(methods(calls)).toEqual(["check", "blobs", "publishedFiles", "publish", "publication"]);
  });

  test("stages a large site in calls each within what one call carries", function* () {
    const half = new Uint8Array(siteFileLimits.mostStagedBytes / 2);
    const built = {
      ...SITE,
      ...Object.fromEntries(Array.from({ length: 150 }, (_, n) => [`page-${n}.html`, `<p>${n}</p>`])),
      "a.bin": half.fill(1),
      "b.bin": new Uint8Array(siteFileLimits.mostStagedBytes / 2).fill(2),
      "c.bin": new Uint8Array(1).fill(3),
    };
    const { result, calls } = yield* deployWith({ ...FIRST_DEPLOY, built });
    expect(result).toEqual(Result.void);
    const batches = staged(calls);
    expect(batches.flat()).toEqual(Object.keys(built));
    expect(batches.map((paths) => paths.length)).toEqual([100, 55, 2]);
    expect(calls.filter((call) => call.method === "stageFiles").every((call) => call.method === "stageFiles" && call.bytesMatch)).toBe(true);
  });

  test("refuses an environment the package doesn't deploy, before anything is read", function* () {
    const { result, calls } = yield* deployWith({ ...FIRST_DEPLOY, environment: "Staging" });
    expect(result).toEqual(Result.fail('"Staging" is not the environment this package deploys its site to ("Production")'));
    expect(calls).toEqual([]);
  });

  for (const { name, built, failure } of [
    {
      name: "a file larger than one call stages",
      built: { ...SITE, "video.mp4": new Uint8Array(siteFileLimits.mostStagedBytes + 1) },
      failure: `dist/video.mp4 is ${siteFileLimits.mostStagedBytes + 1} bytes, larger than the ${siteFileLimits.mostStagedBytes} a file of a site may be`,
    },
    {
      name: "more files than a site may have",
      built: Object.fromEntries(Array.from({ length: siteFileLimits.mostFiles + 1 }, (_, n) => [`f${n}`, ""])),
      failure: `dist holds ${siteFileLimits.mostFiles + 1} files, more than the ${siteFileLimits.mostFiles} a site may have`,
    },
  ]) {
    test(`refuses ${name} before asking the host anything`, function* () {
      const { result, calls } = yield* deployWith({ ...FIRST_DEPLOY, built });
      expect(result).toEqual(Result.fail(failure));
      expect(methods(calls)).toEqual(["check", "blobs"]);
    });
  }

  test("a refusal reading the site is the deploy's failure, and nothing is staged", function* () {
    const refusal = 'jive org jive-sh on static-site-host.site publishedFiles exited with code 1: repository:1000 has no grant of "publish"';
    const { result, calls } = yield* deployWith({ ...FIRST_DEPLOY, published: Result.fail(refusal) });
    expect(result).toEqual(Result.fail(refusal));
    expect(methods(calls)).toEqual(["check", "blobs", "publishedFiles"]);
  });

  test("a staging call that fails stops the deploy before the next one, and nothing is published", function* () {
    const built = Object.fromEntries(Array.from({ length: 150 }, (_, n) => [`page-${n}.html`, `<p>${n}</p>`]));
    const { result, calls } = yield* deployWith({ ...FIRST_DEPLOY, built, stage: () => Result.fail("staging refused") });
    expect(result).toEqual(Result.fail("staging refused"));
    expect(methods(calls)).toEqual(["check", "blobs", "publishedFiles", "stageFiles"]);
  });

  test("a publish the host refuses, the domain's or a concurrent deploy's, is the deploy's failure, and nothing waits", function* () {
    const refusal = "the site's CNAME names evil.example.com but the site is served at docs.jive.sh; publishing doesn't change a site's domain";
    const { result, calls } = yield* deployWith({ ...FIRST_DEPLOY, publish: Result.fail(refusal) });
    expect(result).toEqual(Result.fail(refusal));
    expect(methods(calls)).not.toContain("publication");
  });

  test("fails with GitHub's reason when its build of the revision fails", function* () {
    const { result } = yield* deployWith({ ...FIRST_DEPLOY, publications: [{ status: "building" }, { status: "failed", reason: "Page build failed." }] });
    expect(result).toEqual(Result.fail(`GitHub Pages could not build ${REVISION}: Page build failed.`));
  });

  test("gives up once GitHub Pages has built nothing for the whole timeout", function* () {
    const { result, calls } = yield* deployWith({ ...FIRST_DEPLOY, publications: [{ status: "building" }] });
    expect(result).toEqual(Result.fail(`GitHub Pages had not finished building ${REVISION} after ${Duration.format(BUILD_TIMEOUT)}`));
    expect(calls.filter(({ method }) => method === "publication")).toHaveLength(Duration.toMillis(BUILD_TIMEOUT) / Duration.toMillis(BUILD_POLL_INTERVAL) + 1);
  });
});

describe("stagingBatches", () => {
  const sized = (sizes: ReadonlyArray<number>) => sizes.map((size, n) => ({ path: `f${n}`, size }));
  const shape = (sizes: ReadonlyArray<number>) => stagingBatches(sized(sizes)).map((batch) => batch.map(({ path }) => path));
  const { mostStagedBytes: most, mostStagedFiles } = siteFileLimits;

  buntest.each<{ readonly name: string; readonly sizes: ReadonlyArray<number>; readonly batches: ReadonlyArray<ReadonlyArray<string>> }>([
    { name: "nothing", sizes: [], batches: [] },
    { name: "one call's worth exactly", sizes: [most / 2, most / 2], batches: [["f0", "f1"]] },
    { name: "a byte over one call", sizes: [most / 2, most / 2, 1], batches: [["f0", "f1"], ["f2"]] },
    { name: "a file of exactly one call's bytes", sizes: [1, most, 1], batches: [["f0"], ["f1"], ["f2"]] },
  ])("splits $name by bytes", ({ sizes, batches }) => {
    expect(shape(sizes)).toEqual(batches.map((batch) => [...batch]));
  });

  buntest("splits by count, keeping the site's order", () => {
    const batches = stagingBatches(sized(Array.from({ length: mostStagedFiles * 2 + 1 }, () => 0)));
    expect(batches.map((batch) => batch.length)).toEqual([mostStagedFiles, mostStagedFiles, 1]);
    expect(batches.flat().map(({ path }) => path)).toEqual(Array.from({ length: mostStagedFiles * 2 + 1 }, (_, n) => `f${n}`));
  });

  buntest("keeps every call within the limits, over many random sites", () => {
    for (let round = 0; round < 200; round += 1) {
      const sizes = Array.from({ length: Math.floor(Math.random() * 400) }, () => Math.floor(Math.random() * most));
      const batches = stagingBatches(sized(sizes));
      expect(batches.flat().map(({ size }) => size)).toEqual(sizes);
      for (const batch of batches) {
        expect(batch.length).toBeLessThanOrEqual(mostStagedFiles);
        expect(batch.reduce((total, { size }) => total + size, 0)).toBeLessThanOrEqual(most);
      }
    }
  });
});
