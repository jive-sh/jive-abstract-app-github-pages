import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { Effect, Result, pipe } from "effect";
import { effunct, type EffectGen } from "effective-modules";
import { unpackTar } from "modern-tar";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { AppGithubPagesModules, appGithubPagesModules } from "../index";
import { SiteArchiveImpl } from "./impl";
import type { PackedSite } from "./interface";

/** SiteArchiveImpl on real folders under node_modules/.cache, its archive read back with the library Jive reads it with. */

const site = resolve("node_modules/.cache/site-archive-test");
beforeEach(() => { rmSync(site, { recursive: true, force: true }); mkdirSync(site, { recursive: true }); });
afterAll(() => rmSync(site, { recursive: true, force: true }));

const pack = () => Effect.runPromise(pipe(
  Effect.result(effunct(function* (): EffectGen<PackedSite, string, AppGithubPagesModules.SiteArchive> {
    return yield* (yield* appGithubPagesModules.SiteArchive).pack(site);
  })()),
  Effect.provide(SiteArchiveImpl.Layer),
));

describe("packing a site", () => {
  test("packs every file, hidden and nested ones included, with its bytes", async () => {
    mkdirSync(join(site, "_astro/deep"), { recursive: true });
    writeFileSync(join(site, "index.html"), "<h1>é</h1>");
    writeFileSync(join(site, ".nojekyll"), "");
    writeFileSync(join(site, "_astro/deep/app.js"), new Uint8Array([0, 255, 10]));
    const packed = await pack();
    if (Result.isFailure(packed)) throw new Error(packed.failure);
    const entries = await unpackTar(Bun.gunzipSync(packed.success.archive));
    expect(entries.map(({ header, data }) => ({ name: header.name, type: header.type, bytes: [...(data ?? [])] }))).toEqual([
      { name: ".nojekyll", type: "file", bytes: [] },
      { name: "_astro/deep/app.js", type: "file", bytes: [0, 255, 10] },
      { name: "index.html", type: "file", bytes: [...new TextEncoder().encode("<h1>é</h1>")] },
    ]);
    expect(packed.success.files).toBe(3);
  });

  test("refuses a symlink, whatever it points at", async () => {
    writeFileSync(join(site, "index.html"), "x");
    symlinkSync("/etc/hostname", join(site, "link"));
    const packed = await pack();
    expect(Result.isFailure(packed) && packed.failure).toContain("link is not a file or a folder");
  });

  test("refuses a folder that isn't there", async () => {
    rmSync(site, { recursive: true });
    const packed = await pack();
    expect(Result.isFailure(packed) && packed.failure).toContain(`Cannot list ${site}`);
  });
});
