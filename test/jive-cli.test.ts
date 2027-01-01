import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { BunFileSystem } from "@effect/platform-bun";
import { Array as Arr, Effect, Layer, Option, Result, pipe } from "effect";
import { effunct, type EffectGen } from "effective-modules";
import { currentEnvironment, OSPlatformImpl, type ProcessResult, type SpawnProcessInput } from "jive-abstract-library";
import { existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptySite, fakeJiveOnPath, type FakeJiveOnPath } from "./fake-jive-on-path";
import { AppGithubPagesModules, appGithubPagesModules } from "../src/internal/modules/index";
import { JiveCliImpl } from "../src/internal/modules/jive-cli/impl";
import type { OrganizationAction } from "../src/internal/modules/jive-cli/interface";

/**
 * JiveCliImpl running a real process: the fake `jive` (test/fake-jive.ts), which records its arguments and input file and
 * answers as Jive's command line does.
 */

const action: OrganizationAction = { organization: "jive-sh", resource: "static-site-host.site", action: "published-files", input: { id: "jive-sh/docs" } };

let fake: FakeJiveOnPath;
beforeEach(() => {
  fake = fakeJiveOnPath();
});
afterEach(() => fake.remove());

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

/**
 * OSPlatform as a job whose `jive` is the fake's: it finds only that one, whatever is on this machine's PATH, and runs
 * the process for real with the fake's state file, so no test can reach a real organization.
 */
const withFakeJive = () =>
  pipe(
    JiveCliImpl.Layer,
    Layer.provide(
      OSPlatformImpl.mockLayer({
        *findExecutable(command: string): EffectGen<Option.Option<string>> {
          return command === "jive" ? Option.some(join(fake.folder, "jive")) : Option.none();
        },
        *spawnProcess(input: SpawnProcessInput): EffectGen<ProcessResult, string> {
          if (input.command !== join(fake.folder, "jive")) return yield* Effect.fail(`the test runs only the fake jive, not ${input.command}`);
          return yield* Effect.promise(async () => {
            const proc = Bun.spawn([input.command, ...input.args], { env: { ...currentEnvironment(), ...fake.env }, stdout: "pipe", stderr: "pipe" });
            const [exitCode, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
            return { exitCode, stdout, stderr };
          });
        },
      }),
    ),
    Layer.provide(BunFileSystem.layer),
  );
const inputFolders = () => readdirSync(tmpdir()).filter((name) => name.startsWith("jive-app-github-pages-"));

describe("a job with a jive of its own", () => {
  test("runs it as `jive org <organization> on <resource> <action> --input @<file>`, and answers the JSON it prints", async () => {
    const before = inputFolders();
    expect(await run(withFakeJive())).toEqual(Result.succeed({ status: "found", headSha: JSON.parse("null"), files: [] }));
    const call = Option.getOrThrow(Arr.head(fake.read().calls));
    const inputArgument = Option.getOrThrow(Arr.get(call.args, 6));
    expect(call.args).toEqual(["org", "jive-sh", "on", "static-site-host.site", "published-files", "--input", inputArgument]);
    expect(inputArgument).toMatch(/^@\/.+\/input\.json$/);
    expect(call.input).toEqual({ id: "jive-sh/docs" });
    // The input's folder is gone once the command is done.
    expect(existsSync(inputArgument.slice(1))).toBe(false);
    expect(inputFolders()).toEqual(before);
  });

  test("fails with what it printed on stderr when it exits non-zero, as a refusal does", async () => {
    fake.write({ ...emptySite, refusals: { "published-files": 'Error: repository:1000 has no grant of "publish" on the site "jive-sh/docs"' } });
    expect(await run(withFakeJive())).toEqual(
      Result.fail(
        'jive org jive-sh on static-site-host.site published-files exited with code 1: Error: repository:1000 has no grant of "publish" on the site "jive-sh/docs"',
      ),
    );
  });
});
