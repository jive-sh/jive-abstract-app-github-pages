import type { EffectGen } from "effective-modules";

export interface PackedSite {
  /** A gzipped tar of every file, its root the site's root. */
  readonly archive: Uint8Array<ArrayBuffer>;
  readonly files: number;
}

export interface ISiteArchive {
  /** Packs a folder's files. A symlink fails it, since what it points at may be outside the site. */
  pack(siteDir: string): EffectGen<PackedSite, string>;
}
