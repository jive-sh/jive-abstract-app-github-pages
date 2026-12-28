import { describe, expect, test } from "bun:test";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, Layer, Option, Result, pipe } from "effect";
import { effunct, type EffectGen } from "effective-modules";
import { OSPlatformImpl, type ProcessResult, type SpawnProcessInput } from "jive-abstract-library";
import { AppGithubPagesModules, appGithubPagesModules } from "../index";
import { JIVE_CLI_PACKAGE, JIVE_CLI_TIMEOUT_MS, JiveCliImpl } from "./impl";
import type { OrganizationAction } from "./interface";

/** JiveCliImpl for a job without a `jive` of its own: the pinned release it runs through `bun x`, and what it makes of each answer. */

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

/** OSPlatform as a job without `jive` on PATH has it, recording what the abstract runs and answering it. */
const withoutJive = (answer: ProcessResult) => {
  const spawned: Array<SpawnProcessInput> = [];
  const layer = pipe(
    JiveCliImpl.Layer,
    Layer.provide(
      OSPlatformImpl.mockLayer({
        *findExecutable(): EffectGen<Option.Option<string>> {
          return Option.none();
        },
        *spawnProcess(input: SpawnProcessInput): EffectGen<ProcessResult, string> {
          spawned.push(input);
          return answer;
        },
      }),
    ),
    Layer.provide(BunFileSystem.layer),
  );
  return { layer, spawned };
};

describe("a job without a jive of its own", () => {
  test(`runs ${JIVE_CLI_PACKAGE} through bun x, for at most ten minutes`, async () => {
    const { layer, spawned } = withoutJive({ exitCode: 0, stdout: '{"status":"served"}\n', stderr: "Resolving dependencies\n" });
    expect(await run(layer, { ...action, action: "publication", input: { revision: "r" } })).toEqual(Result.succeed({ status: "served" }));
    expect(spawned.map(({ command, args, maybeTimeoutMs, stdout, stderr }) => ({ command, args: args.slice(0, 8), maybeTimeoutMs, stdout, stderr }))).toEqual([
      {
        command: "bun",
        args: ["x", JIVE_CLI_PACKAGE, "org", "jive-sh", "on", "static-site-host.site", "publication", "--input"],
        maybeTimeoutMs: Option.some(JIVE_CLI_TIMEOUT_MS),
        stdout: "pipe",
        stderr: "pipe",
      },
    ]);
  });

  test.each([
    { name: "says nothing", answer: { exitCode: 1, stdout: "", stderr: "" }, failure: "exited with code 1 and said nothing" },
    { name: "prints other than JSON", answer: { exitCode: 0, stdout: "Published!\n", stderr: "" }, failure: "printed something other than JSON on stdout" },
    {
      name: "prints a long failure",
      answer: { exitCode: 1, stdout: "", stderr: `${"x".repeat(5000)}the reason` },
      failure: `exited with code 1: …${"x".repeat(1990)}the reason`,
    },
  ])("fails, naming the action, when it $name", async ({ answer, failure }) => {
    expect(await run(withoutJive(answer).layer)).toEqual(Result.fail(`jive org jive-sh on static-site-host.site publishedFiles ${failure}`));
  });
});
