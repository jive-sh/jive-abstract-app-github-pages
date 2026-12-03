import { afterAll, beforeEach, describe, expect, test as buntest } from "bun:test";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, Layer, Option, pipe } from "effect";
import { effunct, type EffectGen } from "effective-modules";
import { gunzipSync } from "fflate";
import { OSPlatformImpl } from "jive-abstract-library";
import { unpackTar } from "modern-tar";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { AppGithubPagesModules, appGithubPagesModules } from "../index";
import type { AppGithubPagesConfig } from "../../public/manifest";
import { SiteImpl } from "./impl";

/**
 * SiteImpl's archive of a real folder on disk, unpacked again with modern-tar's strict decoder, the one the GitHub
 * Pages connector reads archives with.
 */

function test(name: string, body: () => EffectGen<void, any, never>) {
  buntest(name, async () => { await Effect.runPromise(effunct(body)()); });
}

const outputDir = resolve(import.meta.dir, "../../../../node_modules/.cache/site-archive-test");
const config: AppGithubPagesConfig = { buildScript: "build", outputDir, domain: Option.some("docs.jive.sh") };

const SITE: Record<string, string> = {
  "index.html": "<!doctype html><title>Docs</title>",
  ".nojekyll": "",
  CNAME: "docs.jive.sh\n",
  "_astro/page.B1x9.js": "console.log('page')",
  "guides/start/index.html": "<h1>Start</h1>",
};

beforeEach(() => {
  rmSync(outputDir, { recursive: true, force: true });
  for (const [path, text] of Object.entries(SITE)) {
    mkdirSync(join(outputDir, path, ".."), { recursive: true });
    writeFileSync(join(outputDir, path), text);
  }
});
afterAll(() => rmSync(outputDir, { recursive: true, force: true }));

const archive = () => pipe(
  Effect.result(effunct(function* (): EffectGen<Uint8Array, string, AppGithubPagesModules.Site> {
    return yield* (yield* appGithubPagesModules.Site).archive(config);
  })()),
  Effect.provide(pipe(SiteImpl.Layer, Layer.provideMerge(OSPlatformImpl.Layer), Layer.provideMerge(BunFileSystem.layer))),
);

describe("archive", () => {
  test("holds exactly the site's files and no folder entries, by their paths from the site's root, in path order", function* () {
    const result = yield* archive();
    if (result._tag !== "Success") throw new Error(result.failure);
    const entries = yield* Effect.promise(() => unpackTar(gunzipSync(result.success), { strict: true }));
    expect(entries.map(({ header }) => header.name)).toEqual(Object.keys(SITE).sort());
    for (const { header, data } of entries) {
      expect(header.type).toBe("file");
      expect(new TextDecoder().decode(data)).toBe(SITE[header.name]!);
    }
  });

  test("packs the same site to the same bytes", function* () {
    const first = yield* archive();
    const second = yield* archive();
    expect(first._tag === "Success" && second._tag === "Success" && Buffer.from(first.success).equals(Buffer.from(second.success))).toBe(true);
  });

  test("refuses a symbolic link, naming it, before packing anything", function* () {
    symlinkSync("/etc/hostname", join(outputDir, "guides", "leak.txt"));
    const result = yield* archive();
    expect(result).toEqual(expect.objectContaining({ _tag: "Failure", failure: `${join(outputDir, "guides/leak.txt")} is a SymbolicLink, not a file; the site may hold only files and folders` }));
  });
});
