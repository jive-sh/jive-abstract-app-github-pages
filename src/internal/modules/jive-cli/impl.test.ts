import { describe, expect, test } from "bun:test";
import { BunFileSystem } from "@effect/platform-bun";
import { Array as Arr, Effect, Layer, Option, Result, Schema, pipe } from "effect";
import { effunct, type EffectGen } from "effective-modules";
import { OSPlatformImpl, type ProcessResult, type SpawnProcessInput } from "jive-abstract-library";
import { readFileSync } from "node:fs";
import { gitBlobSha } from "../../common/git-blob";
import { DomainHostImpl } from "../domain-host/impl";
import { AppGithubPagesModules, appGithubPagesModules } from "../index";
import { StaticSiteHostImpl } from "../static-site-host/impl";
import { JIVE_CLI_PACKAGE, JIVE_CLI_TIMEOUT_MS, JiveCliImpl } from "./impl";
import type { OrganizationAction } from "./interface";

const action: OrganizationAction = { organization: "jive-sh", resource: "static-site-host.site", action: "published-files", input: { id: "jive-sh/docs" } };

const run = (layer: Layer.Layer<AppGithubPagesModules.JiveCli>) =>
  Effect.runPromise(
    pipe(
      Effect.result(
        effunct(function* (): EffectGen<unknown, string, AppGithubPagesModules.JiveCli> {
          return yield* (yield* appGithubPagesModules.JiveCli).on(action);
        })(),
      ),
      Effect.provide(layer),
    ),
  );

/** OSPlatform as a job has it, recording what the abstract runs and answering each run from its arguments. */
const platform = (maybeJive: Option.Option<string>, answer: (input: SpawnProcessInput) => ProcessResult) => {
  const spawned: Array<SpawnProcessInput> = [];
  const layer = pipe(
    JiveCliImpl.Layer,
    Layer.provide(
      OSPlatformImpl.mockLayer({
        *findExecutable(command: string): EffectGen<Option.Option<string>> {
          expect(command).toBe("jive");
          return maybeJive;
        },
        *spawnProcess(input: SpawnProcessInput): EffectGen<ProcessResult, string> {
          spawned.push(input);
          return answer(input);
        },
      }),
    ),
    Layer.provide(BunFileSystem.layer),
  );
  return { layer, spawned };
};

const VERSION: ProcessResult = { exitCode: 0, stdout: "0.42.1\n", stderr: "" };
const isVersion = ({ args }: SpawnProcessInput) => args.includes("--version");

/** OSPlatform as a job without `jive` on PATH has it: `--version` answers the CLI version, any action answers `answer`. */
const withoutJive = (answer: ProcessResult) => platform(Option.none(), (input) => (isVersion(input) ? VERSION : answer));

const inputFile = expect.stringMatching(/^@.+[\\/]input\.json$/);
const ran = (spawned: ReadonlyArray<SpawnProcessInput>) =>
  spawned.map(({ command, args, maybeTimeoutMs, stdout, stderr }) => ({ command, args, maybeTimeoutMs, stdout, stderr }));

const decodeInput = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

test.each([
  { command: "/usr/local/bin/jive", maybeJive: Option.some("/usr/local/bin/jive"), prefix: [] },
  { command: "bun", maybeJive: Option.none<string>(), prefix: ["x", "@jive-sh/jive"] },
])("passes the exact site and DNS arguments and input files through $command", async ({ command, maybeJive, prefix }) => {
  const site = { organization: "jive-sh", site: "jive-sh/docs" };
  const id = site.site;
  const bytes = new TextEncoder().encode("docs");
  const path = "index.html";
  const files = [{ path, sha: gitBlobSha(bytes) }];
  const revision = "d".repeat(40);
  const spec = { zone: "jive.sh", name: "docs", type: "CNAME", values: ["jive-sh.github.io"] };
  const record = { ...spec, id: "jive.sh/docs/cname", ttlSeconds: 300 };
  const ready = { status: "ready", resource: record };
  const empty = { status: "found", headSha: JSON.parse("null"), files: [] };
  const staged = { status: "staged", files };
  const operations = [
    { resource: "static-site-host.site", action: "published-files", input: { id }, answer: empty },
    { resource: "static-site-host.site", action: "stage-files", input: { id, files: [{ path, contentBase64: "ZG9jcw==" }] }, answer: staged },
    {
      resource: "static-site-host.site",
      action: "publish",
      input: { id, files, message: "Deploy", expectedHeadSha: JSON.parse("null") },
      answer: { status: "published", revision },
    },
    { resource: "static-site-host.site", action: "publication", input: { id, revision }, answer: { status: "served" } },
    { resource: "domain-host.zone", action: "get", input: { id: "jive.sh" }, answer: { status: "missing" } },
    { resource: "domain-host.record-set", action: "get", input: { id: record.id }, answer: { status: "missing" } },
    { resource: "domain-host.record-set", action: "create", input: { spec }, answer: ready },
    { resource: "domain-host.record-set", action: "update", input: { id: record.id, changes: { values: spec.values } }, answer: ready },
  ];
  const inputs: Array<unknown> = [];
  const { layer, spawned } = platform(maybeJive, (request) => {
    if (isVersion(request)) return VERSION;
    const { answer } = Option.getOrThrow(Arr.get(operations, inputs.length));
    const file = Option.getOrThrow(Arr.last(request.args));
    inputs.push(decodeInput(readFileSync(file.slice(1), "utf8")));
    return { exitCode: 0, stdout: JSON.stringify(answer), stderr: "Resolving dependencies\n" };
  });
  await Effect.runPromise(
    pipe(
      effunct(function* (): EffectGen<void, string, AppGithubPagesModules.StaticSiteHost | AppGithubPagesModules.DomainHost> {
        const sites = yield* appGithubPagesModules.StaticSiteHost;
        const dns = yield* appGithubPagesModules.DomainHost;
        const { maybeHead } = yield* sites.publishedFiles(site);
        yield* sites.stageFiles(site, [{ path, bytes }]);
        const published = yield* sites.publish(site, { files, message: "Deploy", maybeExpectedHead: maybeHead });
        yield* sites.publication(site, published);
        yield* dns.getZone(site.organization, spec.zone);
        yield* dns.getRecordSet(site.organization, record.id);
        yield* dns.createRecordSet(site.organization, spec);
        yield* dns.updateRecordSet(site.organization, { id: record.id, values: spec.values });
      })(),
      Effect.provide(pipe(Layer.mergeAll(StaticSiteHostImpl.Layer, DomainHostImpl.Layer), Layer.provide(layer))),
    ),
  );
  const processOptions = { command, maybeTimeoutMs: Option.some(JIVE_CLI_TIMEOUT_MS), stdout: "pipe", stderr: "pipe" } as const;
  expect(ran(spawned)).toEqual([
    ...(Option.isNone(maybeJive) ? [{ ...processOptions, args: [...prefix, "--version"] }] : []),
    ...operations.map(({ resource, action }) => ({
      ...processOptions,
      args: [...prefix, "org", "jive-sh", "on", resource, action, "--input", inputFile],
    })),
  ]);
  expect(inputs).toEqual(operations.map(({ input }) => input));
});

describe("a job without a jive of its own", () => {
  test("uses unpinned @jive-sh/jive so deploy jobs track current CLI and organization protocol changes", () => {
    expect(JIVE_CLI_PACKAGE).toBe("@jive-sh/jive");
  });

  test(`fails before any action, quoting stderr, when bun x cannot install ${JIVE_CLI_PACKAGE}`, async () => {
    const { layer, spawned } = platform(Option.none(), () => ({
      exitCode: 1,
      stdout: "",
      stderr: "error: GET https://registry.npmjs.org/@jive-sh%2fjive - 503\n",
    }));
    expect(await run(layer)).toEqual(
      Result.fail(`bun x ${JIVE_CLI_PACKAGE} --version exited with code 1: error: GET https://registry.npmjs.org/@jive-sh%2fjive - 503`),
    );
    expect(spawned.map(({ args }) => args)).toEqual([["x", JIVE_CLI_PACKAGE, "--version"]]);
  });

  test.each([
    { name: "says nothing", answer: { exitCode: 1, stdout: "", stderr: "" }, failure: "exited with code 1 and said nothing" },
    {
      name: "prints other than JSON",
      answer: { exitCode: 0, stdout: 'CI is set: not registering jive-daemon\n{"files":[]}\n', stderr: "" },
      failure: 'printed something other than JSON on stdout: CI is set: not registering jive-daemon\n{"files":[]}',
    },
    { name: "prints nothing", answer: { exitCode: 0, stdout: "\n", stderr: "" }, failure: "printed something other than JSON on stdout: nothing" },
    {
      name: "prints a long non-JSON answer",
      answer: { exitCode: 0, stdout: "y".repeat(500), stderr: "" },
      failure: `printed something other than JSON on stdout: ${"y".repeat(300)}…`,
    },
    {
      name: "prints a long failure",
      answer: { exitCode: 1, stdout: "", stderr: `${"x".repeat(5000)}the reason` },
      failure: `exited with code 1: …${"x".repeat(1990)}the reason`,
    },
  ])("fails, naming the action, when it $name", async ({ answer, failure }) => {
    expect(await run(withoutJive(answer).layer)).toEqual(Result.fail(`jive org jive-sh on static-site-host.site published-files ${failure}`));
  });
});
