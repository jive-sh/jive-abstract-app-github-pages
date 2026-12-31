import { afterAll, beforeEach, describe, expect, test as buntest } from "bun:test";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, Layer, Logger, Option, pipe } from "effect";
import { effunct, type EffectGen } from "effective-modules";
import { OSPlatformImpl, SPAWN_PROCESS_DEFAULTS, type SpawnProcessInput } from "jive-abstract-library";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { AppGithubPagesConfig } from "../../public/manifest";
import { AppGithubPagesModules, appGithubPagesModules } from "../index";
import { SiteImpl } from "./impl";
import type { ISite } from "./interface";

/**
 * SiteImpl on a real folder on disk. The build script is a fake process, since what it writes is there already, and
 * `files` checks the built tree holds only regular files and folders (no symlinks or `.git` metadata).
 */

function test(name: string, body: () => EffectGen<void, unknown, never>) {
  buntest(name, async () => {
    await Effect.runPromise(effunct(body)());
  });
}

const packageRoot = resolve(import.meta.dir, "../../../../node_modules/.cache/site-files-test");
const outputDir = join(packageRoot, "dist");
const cname = join(outputDir, "CNAME");
const config: AppGithubPagesConfig = {
  domain: Option.some("docs.jive.sh"),
};

const SITE: Record<string, string> = {
  "index.html": "<!doctype html><title>Docs</title>",
  ".nojekyll": "",
  CNAME: "docs.jive.sh\n",
  "_astro/page.B1x9.js": "console.log('page')",
  "guides/start/index.html": "<h1>Start</h1>",
};

beforeEach(async () => {
  rmSync(packageRoot, { recursive: true, force: true });
  await Promise.all(Object.entries(SITE).map(([path, text]) => Bun.write(join(outputDir, path), text)));
});
afterAll(() => rmSync(packageRoot, { recursive: true, force: true }));

const run = <A>(body: (site: ISite) => EffectGen<A, string>) => {
  const osPlatform = OSPlatformImpl.mockLayer({
    *getCurrentDirectory() {
      return packageRoot;
    },
  });
  return pipe(
    Effect.result(
      effunct(function* (): EffectGen<A, string, AppGithubPagesModules.Site> {
        return yield* body(yield* appGithubPagesModules.Site);
      })(),
    ),
    Effect.provide(pipe(SiteImpl.Layer, Layer.provide(osPlatform), Layer.provide(BunFileSystem.layer))),
  );
};

const listFiles = () => run((site) => site.files());

/** Leaves the site with this CNAME file, or without one. */
function* putCname(maybeText: Option.Option<string>) {
  rmSync(cname, { force: true });
  yield* Option.match(maybeText, {
    onNone: () => Effect.void,
    onSome: (text) => Effect.promise(() => Bun.write(cname, text)),
  });
}

const maybeDomain = Option.some("docs.jive.sh");

/** Builds the site with a build script that exits with `exitCode`; returns what was run and every line logged. */
function build(input: { readonly domain: Option.Option<string>; readonly exitCode: number }) {
  const spawned: Array<SpawnProcessInput> = [];
  const logs: Array<string> = [];
  const osPlatform = OSPlatformImpl.mockLayer({
    *getCurrentDirectory() {
      return packageRoot;
    },
    *spawnProcess(process: SpawnProcessInput) {
      yield* Effect.sync(() => spawned.push(process));
      return { exitCode: input.exitCode, stdout: "", stderr: "" };
    },
  });
  return pipe(
    Effect.result(
      effunct(function* (): EffectGen<void, string, AppGithubPagesModules.Site> {
        yield* (yield* appGithubPagesModules.Site).build({
          domain: input.domain,
        });
      })(),
    ),
    Effect.provide(pipe(SiteImpl.Layer, Layer.provide(osPlatform), Layer.provide(BunFileSystem.layer))),
    Effect.provide(
      Logger.layer([
        Logger.make(({ logLevel, message }) => {
          logs.push(`${logLevel}: ${String(message)}`);
        }),
      ]),
    ),
    Effect.map((result) => ({ result, spawned, logs })),
  );
}

describe("build", () => {
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly domain: Option.Option<string>;
    readonly maybeCname: Option.Option<string>;
    readonly maybeWritten: Option.Option<string>;
    readonly warnings: ReadonlyArray<string>;
  }> = [
    {
      name: "writes the domain's CNAME",
      domain: maybeDomain,
      maybeCname: Option.none(),
      maybeWritten: Option.some("docs.jive.sh\n"),
      warnings: [],
    },
    {
      name: "keeps a CNAME that names the domain, whatever space is around it",
      domain: maybeDomain,
      maybeCname: Option.some(" docs.jive.sh"),
      maybeWritten: Option.some("docs.jive.sh\n"),
      warnings: [],
    },
    {
      name: "replaces a CNAME that names another domain, saying which",
      domain: maybeDomain,
      maybeCname: Option.some("old.jive.sh\n"),
      maybeWritten: Option.some("docs.jive.sh\n"),
      warnings: ['Warn: dist/CNAME named "old.jive.sh"; replaced with jive.app-github-pages.domain, "docs.jive.sh"'],
    },
    {
      name: "removes a CNAME when there is no domain, saying what it named",
      domain: Option.none(),
      maybeCname: Option.some("old.jive.sh\n"),
      maybeWritten: Option.none(),
      warnings: ['Warn: Removed dist/CNAME, which named "old.jive.sh": jive.app-github-pages.domain is null, so the site is served without a custom domain'],
    },
    {
      name: "writes no CNAME without a domain",
      domain: Option.none(),
      maybeCname: Option.none(),
      maybeWritten: Option.none(),
      warnings: [],
    },
  ];
  for (const { name, domain, maybeCname, maybeWritten, warnings } of cases) {
    test(name, function* () {
      yield* putCname(maybeCname);
      rmSync(join(outputDir, ".nojekyll"));
      const { result, spawned, logs } = yield* build({ domain, exitCode: 0 });
      expect(result._tag).toBe("Success");
      expect(spawned).toEqual([
        {
          ...SPAWN_PROCESS_DEFAULTS,
          command: "bun",
          args: ["run", "build"],
          stdout: "inherit",
          stderr: "inherit",
        },
      ]);
      expect(existsSync(cname) ? Option.some(readFileSync(cname, "utf8")) : Option.none()).toEqual(maybeWritten);
      expect(readFileSync(join(outputDir, ".nojekyll"), "utf8")).toBe("");
      expect(logs.filter((line) => line.startsWith("Warn: "))).toEqual([...warnings]);
    });
  }

  test("adds nothing to the site when the build script fails", function* () {
    yield* putCname(Option.none());
    const { result } = yield* build({ domain: maybeDomain, exitCode: 3 });
    expect(result).toEqual(
      expect.objectContaining({
        _tag: "Failure",
        failure: "bun run build exited with code 3",
      }),
    );
    expect(existsSync(cname)).toBe(false);
  });

  test("fails, naming dist/index.html, when the build script wrote no index.html", function* () {
    rmSync(join(outputDir, "index.html"));
    const { result } = yield* build({ domain: maybeDomain, exitCode: 0 });
    expect(result).toEqual(
      expect.objectContaining({
        _tag: "Failure",
        failure: expect.stringContaining(
          'bun run build wrote no dist/index.html, which GitHub Pages serves at the site\'s root; ensure the "build" script writes its output into "dist/"',
        ),
      }),
    );
  });
});

describe("check", () => {
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly domain: Option.Option<string>;
    readonly maybeCname: Option.Option<string>;
    readonly problems: ReadonlyArray<string>;
  }> = [
    {
      name: "a CNAME naming the domain",
      domain: maybeDomain,
      maybeCname: Option.some("docs.jive.sh\n"),
      problems: [],
    },
    {
      name: "a CNAME naming another domain",
      domain: maybeDomain,
      maybeCname: Option.some("old.jive.sh\n"),
      problems: ['dist/CNAME names "old.jive.sh", not jive.app-github-pages.domain "docs.jive.sh"'],
    },
    {
      name: "an empty CNAME",
      domain: maybeDomain,
      maybeCname: Option.some(""),
      problems: ['dist/CNAME names "", not jive.app-github-pages.domain "docs.jive.sh"'],
    },
    {
      name: "no CNAME for the domain",
      domain: maybeDomain,
      maybeCname: Option.none(),
      problems: ["dist/CNAME is missing, so GitHub Pages would not serve the site at docs.jive.sh"],
    },
    {
      name: "a CNAME without a domain",
      domain: Option.none(),
      maybeCname: Option.some("old.jive.sh\n"),
      problems: ['dist/CNAME names "old.jive.sh", but jive.app-github-pages.domain is null'],
    },
    {
      name: "neither a CNAME nor a domain",
      domain: Option.none(),
      maybeCname: Option.none(),
      problems: [],
    },
  ];
  for (const { name, domain, maybeCname, problems } of cases) {
    test(`${problems.length === 0 ? "passes" : "refuses"} ${name}`, function* () {
      yield* putCname(maybeCname);
      const result = yield* run((site) => site.check({ ...config, domain }));
      expect(result).toEqual(
        expect.objectContaining(
          problems.length === 0
            ? { _tag: "Success" }
            : {
                _tag: "Failure",
                failure: `dist is not a site ready to publish; run jive:cicd:build:\n${problems.map((problem) => `  - ${problem}`).join("\n")}`,
              },
        ),
      );
    });
  }
});

describe("files", () => {
  test("lists every regular file in sorted POSIX path order", function* () {
    const result = yield* listFiles();
    expect(result).toEqual(
      expect.objectContaining({
        _tag: "Success",
        success: Object.keys(SITE).sort(),
      }),
    );
  });

  test("refuses a symbolic link, naming it", function* () {
    symlinkSync("/etc/hostname", join(outputDir, "guides", "leak.txt"));
    const result = yield* listFiles();
    expect(result).toEqual(
      expect.objectContaining({
        _tag: "Failure",
        failure: "dist/guides/leak.txt is a SymbolicLink, not a file; the site may hold only files and folders",
      }),
    );
  });

  test("refuses a .git directory inside dist/", function* () {
    mkdirSync(join(outputDir, ".git"), { recursive: true });
    writeFileSync(join(outputDir, ".git", "HEAD"), "ref: refs/heads/main\n");
    const result = yield* listFiles();
    expect(result).toEqual(
      expect.objectContaining({
        _tag: "Failure",
        failure: "dist/.git is a .git entry; the built site may not contain Git metadata",
      }),
    );
  });
});

describe("blobs and contents", () => {
  test("names each file by the blob git itself makes of it, with its size, in the order files lists them", function* () {
    // An image whose bytes aren't text, and an empty file: git hashes both as they are.
    writeFileSync(join(outputDir, "logo.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x0d, 0x0a]));
    const result = yield* run((site) => site.blobs());
    if (result._tag !== "Success") throw new Error(JSON.stringify(result));
    const listed = yield* listFiles();
    expect(result.success.map(({ path }) => path)).toEqual(listed._tag === "Success" ? [...listed.success] : []);
    for (const { path, sha, size } of result.success) {
      const hashed = Bun.spawnSync(["git", "hash-object", "--no-filters", join(outputDir, path)], { stdout: "pipe" });
      expect({ path, sha, size }).toEqual({ path, sha: hashed.stdout.toString().trim(), size: readFileSync(join(outputDir, path)).byteLength });
    }
  });

  test("reads a file's bytes by its path from dist/", function* () {
    const result = yield* run((site) => site.contents("guides/start/index.html"));
    expect(result).toEqual(expect.objectContaining({ _tag: "Success", success: new TextEncoder().encode("<h1>Start</h1>") }));
    expect(yield* run((site) => site.contents("missing.html"))).toEqual(
      expect.objectContaining({ _tag: "Failure", failure: expect.stringContaining("Cannot read dist/missing.html") }),
    );
  });
});
