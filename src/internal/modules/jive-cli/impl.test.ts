import { describe, expect, test } from "bun:test";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, Layer, Option, Result, pipe } from "effect";
import { effunct, type EffectGen } from "effective-modules";
import { OSPlatformImpl, type ProcessResult, type SpawnProcessInput } from "jive-abstract-library";
import { AppGithubPagesModules, appGithubPagesModules } from "../index";
import { JIVE_CLI_PACKAGE, JIVE_CLI_TIMEOUT_MS, JiveCliImpl } from "./impl";
import type { OrganizationAction } from "./interface";

/** JiveCliImpl for a job without a `jive` of its own: the CLI package it runs through `bun x`, and what it makes of each answer. */

const action: OrganizationAction = { organization: "jive-sh", resource: "static-site-host.site", action: "publishedFiles", input: { id: "jive-sh/docs" } };

const run = (layer: Layer.Layer<AppGithubPagesModules.JiveCli>, asked: OrganizationAction = action) =>
  Effect.runPromise(
    pipe(
      Effect.result(
        effunct(function* (): EffectGen<unknown, string, AppGithubPagesModules.JiveCli> {
          return yield* (yield* appGithubPagesModules.JiveCli).on(asked);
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
        *findExecutable(): EffectGen<Option.Option<string>> {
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

/** What the abstract ran, without the temporary input file's path. */
const ran = (spawned: ReadonlyArray<SpawnProcessInput>) =>
  spawned.map(({ command, args, maybeTimeoutMs, stdout, stderr }) => ({ command, args: args.slice(0, 8), maybeTimeoutMs, stdout, stderr }));

describe("a job without a jive of its own", () => {
  test("uses unpinned @jive-sh/jive so deploy jobs track current CLI and organization protocol changes", () => {
    expect(JIVE_CLI_PACKAGE).toBe("@jive-sh/jive");
  });

  test(`installs ${JIVE_CLI_PACKAGE} through bun x once, then runs each action through it for at most ten minutes`, async () => {
    const { layer, spawned } = withoutJive({ exitCode: 0, stdout: '{"status":"served"}\n', stderr: "Resolving dependencies\n" });
    const twice = Effect.runPromise(
      pipe(
        effunct(function* (): EffectGen<ReadonlyArray<unknown>, string, AppGithubPagesModules.JiveCli> {
          const jive = yield* appGithubPagesModules.JiveCli;
          return [
            yield* jive.on({ ...action, action: "stageFiles", input: {} }),
            yield* jive.on({ ...action, action: "publication", input: { revision: "r" } }),
          ];
        })(),
        Effect.provide(layer),
      ),
    );
    expect(await twice).toEqual([{ status: "served" }, { status: "served" }]);
    const viaBunX = { command: "bun", maybeTimeoutMs: Option.some(JIVE_CLI_TIMEOUT_MS), stdout: "pipe", stderr: "pipe" } as const;
    expect(ran(spawned)).toEqual([
      { ...viaBunX, args: ["x", JIVE_CLI_PACKAGE, "--version"] },
      { ...viaBunX, args: ["x", JIVE_CLI_PACKAGE, "org", "jive-sh", "on", "static-site-host.site", "stageFiles", "--input"] },
      { ...viaBunX, args: ["x", JIVE_CLI_PACKAGE, "org", "jive-sh", "on", "static-site-host.site", "publication", "--input"] },
    ]);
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
    expect(await run(withoutJive(answer).layer)).toEqual(Result.fail(`jive org jive-sh on static-site-host.site publishedFiles ${failure}`));
  });
});

describe("a job with a jive of its own", () => {
  test("runs each action through it, without installing the CLI via bun x", async () => {
    const { layer, spawned } = platform(Option.some("/usr/local/bin/jive"), () => ({ exitCode: 0, stdout: '{"files":[]}', stderr: "" }));
    expect(await run(layer)).toEqual(Result.succeed({ files: [] }));
    expect(spawned.map(({ command, args }) => ({ command, args: args.slice(0, 6) }))).toEqual([
      { command: "/usr/local/bin/jive", args: ["org", "jive-sh", "on", "static-site-host.site", "publishedFiles", "--input"] },
    ]);
  });
});
