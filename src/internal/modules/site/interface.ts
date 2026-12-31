import type { EffectGen } from "effective-modules";
import type { AppGithubPagesConfig } from "../../public/manifest";

/** The built site in `dist/`: what GitHub Pages serves once the deploy has published it. */
export interface ISite {
  /**
   * Runs `bun run build`, checks it wrote `dist/index.html`, then makes the site's `CNAME` file name `domain`
   * (removing one when `domain` is null, since `domain` is the only place the domain is set) and adds `.nojekyll`.
   */
  build(config: AppGithubPagesConfig): EffectGen<void, string>;
  /** Checks `dist/` holds a site the build finished: `dist/index.html`, `dist/.nojekyll`, and a `CNAME` file exactly when `domain` is set, naming it. */
  check(config: AppGithubPagesConfig): EffectGen<void, string>;
  /**
   * Lists every file under `dist/` as sorted POSIX paths relative to `dist/`. Fails on symbolic links,
   * special files, or a `.git` entry inside `dist/` so only regular site files are committed and pushed.
   */
  files(): EffectGen<ReadonlyArray<string>, string>;
  /** Each file `files` lists, with the git blob SHA-1 of its bytes and its size, as a static site host names it. */
  blobs(): EffectGen<ReadonlyArray<BuiltFile>, string>;
  /** The bytes of one file of the site, by its path from `dist/`. */
  contents(path: string): EffectGen<Uint8Array, string>;
}

/** A file of the built site: its POSIX path from `dist/`, the git blob SHA-1 of its bytes, and how many bytes it has. */
export interface BuiltFile {
  readonly path: string;
  readonly sha: string;
  readonly size: number;
}
