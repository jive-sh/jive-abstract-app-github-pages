import { afterAll, expect, test } from "bun:test";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, Layer, Option, pipe } from "effect";
import { effunct, type EffectGen } from "effective-modules";
import { OSPlatformImpl, SPAWN_PROCESS_DEFAULTS, type SpawnProcessInput } from "jive-abstract-library";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AppGithubPagesModules, appGithubPagesModules } from "../index";
import { ScaffoldImpl } from "./impl";

/** ScaffoldImpl writing to a real folder, with a fake `bun install`. What it writes is tested in test/hooks.test.ts. */

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "scaffold-test-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

async function create(input: { readonly directory: string; readonly install: boolean; readonly installExitCode: number }) {
  const spawned: Array<SpawnProcessInput> = [];
  const osPlatform = OSPlatformImpl.mockLayer({
    *spawnProcess(process: SpawnProcessInput) {
      yield* Effect.sync(() => spawned.push(process));
      return { exitCode: input.installExitCode, stdout: "", stderr: "" };
    },
  });
  const result = await Effect.runPromise(
    pipe(
      Effect.result(
        effunct(function* (): EffectGen<ReadonlyArray<string>, string, AppGithubPagesModules.Scaffold> {
          return yield* (yield* appGithubPagesModules.Scaffold).create({
            directory: input.directory,
            scaffold: { packageName: "@acme/docs", domain: Option.none(), abstractVersion: "0.1.0" },
            install: input.install,
          });
        })(),
      ),
      Effect.provide(pipe(ScaffoldImpl.Layer, Layer.provide(osPlatform), Layer.provide(BunFileSystem.layer))),
    ),
  );
  return { result, spawned };
}

test("runs bun install in the new package's folder, with its output on this process's", async () => {
  const directory = join(scratch, "installed");
  const { result, spawned } = await create({ directory, install: true, installExitCode: 0 });
  expect(result._tag).toBe("Success");
  expect(spawned).toEqual([
    { ...SPAWN_PROCESS_DEFAULTS, command: "bun", args: ["install"], maybeCwd: Option.some(directory), stdout: "inherit", stderr: "inherit" },
  ]);
});

test("runs nothing when it is told not to install", async () => {
  const { result, spawned } = await create({ directory: join(scratch, "not-installed"), install: false, installExitCode: 0 });
  expect(result._tag).toBe("Success");
  expect(spawned).toEqual([]);
});

test("says the files are written when bun install fails", async () => {
  const directory = join(scratch, "failed");
  const { result } = await create({ directory, install: true, installExitCode: 3 });
  expect(result).toEqual(expect.objectContaining({ _tag: "Failure", failure: `bun install in ${directory} exited with code 3; the files are written` }));
  expect(existsSync(join(directory, "package.json"))).toBe(true);
});
