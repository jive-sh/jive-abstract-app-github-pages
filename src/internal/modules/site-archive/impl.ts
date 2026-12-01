import { Effect } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { packTar } from "modern-tar";
import { lstat, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { appGithubPagesModules } from "../index";
import type { ISiteArchive, PackedSite } from "./interface";

/** The most an archive may be, as @jive-sh/server takes it (`LARGEST_SITE_ARCHIVE_BYTES`), said here before it is sent. */
export const LARGEST_ARCHIVE_BYTES = 20 * 1024 * 1024;

const failure = (what: string) => (error: unknown) => `Cannot ${what}: ${error instanceof Error ? error.message : String(error)}`;

export class SiteArchiveImpl extends implementing(appGithubPagesModules.SiteArchive) implements ISiteArchive {
  *pack(siteDir: string): EffectGen<PackedSite, string> {
    // Sorted, so the same site packs to the same files in the same order on every machine.
    const names = (yield* Effect.tryPromise({ try: () => readdir(siteDir, { recursive: true }), catch: failure(`list ${siteDir}`) })).map((name) => name.replaceAll("\\", "/")).sort();
    const entries: Array<{ readonly header: { readonly name: string; readonly size: number }; readonly body: Uint8Array }> = [];
    for (const name of names) {
      const path = join(siteDir, name);
      const found = yield* Effect.tryPromise({ try: () => lstat(path), catch: failure(`read ${path}`) });
      if (found.isDirectory()) continue;
      if (!found.isFile()) return yield* Effect.fail(`${path} is not a file or a folder (a symlink, for one), so the site can't be packed; have the build write the file itself`);
      const body = yield* Effect.tryPromise({ try: () => readFile(path), catch: failure(`read ${path}`) });
      entries.push({ header: { name, size: body.byteLength }, body });
    }
    const tar = yield* Effect.tryPromise({ try: () => packTar(entries), catch: failure(`pack ${siteDir}`) });
    const archive = Bun.gzipSync(new Uint8Array(tar));
    if (archive.byteLength > LARGEST_ARCHIVE_BYTES) {
      return yield* Effect.fail(`${siteDir} packs to ${archive.byteLength} bytes, and Jive takes a site of at most ${LARGEST_ARCHIVE_BYTES}`);
    }
    return { archive, files: entries.length };
  }
}
