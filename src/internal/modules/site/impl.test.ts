import { afterAll, beforeEach, describe, expect, test as buntest } from "bun:test";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, Layer, Option, pipe } from "effect";
import { effunct, type EffectGen } from "effective-modules";
import { gunzipSync } from "fflate";
import { OSPlatformImpl } from "jive-abstract-library";
import { unpackTar } from "modern-tar";
import { rmSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { AppGithubPagesModules, appGithubPagesModules } from "../index";
import type { ISite } from "./interface";
import type { AppGithubPagesConfig } from "../../public/manifest";
import { SiteImpl } from "./impl";

/**
 * SiteImpl's archive of a real folder on disk, unpacked again with modern-tar's strict decoder, the one the GitHub
 * Pages connector reads archives with.
 */

function test(name: string, body: () => EffectGen<void, unknown, never>) {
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

beforeEach(async () => {
  rmSync(outputDir, { recursive: true, force: true });
  await Promise.all(Object.entries(SITE).map(([path, text]) => Bun.write(join(outputDir, path), text)));
});
afterAll(() => rmSync(outputDir, { recursive: true, force: true }));

const run = <A>(body: (site: ISite) => EffectGen<A, string>) => pipe(
  Effect.result(effunct(function* (): EffectGen<A, string, AppGithubPagesModules.Site> {
    return yield* body(yield* appGithubPagesModules.Site);
  })()),
  Effect.provide(pipe(SiteImpl.Layer, Layer.provideMerge(OSPlatformImpl.Layer), Layer.provideMerge(BunFileSystem.layer))),
);

const archive = () => run((site) => site.archive(config));

describe("check", () => {
  const withDomain = Option.some("docs.jive.sh");
  const cname = join(outputDir, "CNAME");
  const cases: ReadonlyArray<{ readonly name: string; readonly domain: Option.Option<string>; readonly maybeCname: Option.Option<string>; readonly problems: ReadonlyArray<string> }> = [
    { name: "a CNAME naming the domain", domain: withDomain, maybeCname: Option.some("docs.jive.sh\n"), problems: [] },
    { name: "a CNAME naming another domain", domain: withDomain, maybeCname: Option.some("old.jive.sh\n"), problems: [`${cname} names "old.jive.sh", not jive.app-github-pages.domain "docs.jive.sh"`] },
    { name: "an empty CNAME", domain: withDomain, maybeCname: Option.some(""), problems: [`${cname} names "", not jive.app-github-pages.domain "docs.jive.sh"`] },
    { name: "no CNAME for the domain", domain: withDomain, maybeCname: Option.none(), problems: [`${cname} is missing, so GitHub Pages would not serve the site at docs.jive.sh`] },
    { name: "a CNAME without a domain", domain: Option.none(), maybeCname: Option.some("old.jive.sh\n"), problems: [`${cname} names "old.jive.sh", but jive.app-github-pages.domain is null`] },
    { name: "neither a CNAME nor a domain", domain: Option.none(), maybeCname: Option.none(), problems: [] },
  ];
  for (const { name, domain, maybeCname, problems } of cases) {
    test(`${problems.length === 0 ? "passes" : "refuses"} ${name}`, function* () {
      rmSync(cname);
      yield* Option.match(maybeCname, { onNone: () => Effect.void, onSome: (text) => Effect.promise(() => Bun.write(cname, text)) });
      const result = yield* run((site) => site.check({ ...config, domain }));
      expect(result).toEqual(expect.objectContaining(problems.length === 0
        ? { _tag: "Success" }
        : { _tag: "Failure", failure: `${outputDir} is not a site ready to publish; run jive:cicd:build:\n${problems.map((problem) => `  - ${problem}`).join("\n")}` }));
    });
  }
});

describe("archive", () => {
  test("holds exactly the site's files and no folder entries, by their paths from the site's root, in path order", function* () {
    const result = yield* archive();
    if (result._tag !== "Success") throw new Error(result.failure);
    const entries = yield* Effect.promise(() => unpackTar(gunzipSync(result.success), { strict: true }));
    expect(entries.map((entry) => entry.header.name)).toEqual(Object.keys(SITE).sort());
    expect(entries.map((entry) => ({
      name: entry.header.name,
      maybeType: Option.fromUndefinedOr(entry.header.type),
      maybeText: Option.map(Option.fromUndefinedOr(entry.data), (data) => new TextDecoder().decode(data)),
    }))).toEqual(expect.arrayContaining(Object.entries(SITE).map(([name, text]) => ({ name, maybeType: Option.some("file"), maybeText: Option.some(text) }))));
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
