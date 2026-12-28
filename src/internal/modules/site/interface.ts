import type { EffectGen } from "effective-modules";
import type { AppGithubPagesConfig } from "../../public/manifest";

/** The built site in `outputDir`: what GitHub Pages serves once the deploy has published it. */
export interface ISite {
  /**
   * Runs the package's `buildScript`, checks it wrote `index.html` into `outputDir`, then makes the site's CNAME
   * file name `domain` (removing one when `domain` is null, since `domain` is the only place the domain is set) and
   * adds `.nojekyll`.
   */
  build(config: AppGithubPagesConfig): EffectGen<void, string>;
  /** Checks `outputDir` holds a site the build finished: `index.html`, `.nojekyll`, and a CNAME file exactly when `domain` is set, naming it. */
  check(config: AppGithubPagesConfig): EffectGen<void, string>;
  /**
   * Lists every file under `outputDir` as sorted POSIX paths relative to `outputDir`. Fails on symbolic links,
   * special files, or a `.git` entry inside `outputDir` so only regular site files are committed and pushed.
   */
  files(config: AppGithubPagesConfig): EffectGen<ReadonlyArray<string>, string>;
  /** Each file `files` lists, with the git blob SHA-1 of its bytes and its size, as a static site host names it. */
  blobs(config: AppGithubPagesConfig): EffectGen<ReadonlyArray<BuiltFile>, string>;
  /** The bytes of one file of the site, by its path from `outputDir`. */
  contents(config: AppGithubPagesConfig, path: string): EffectGen<Uint8Array, string>;
}

/** A file of the built site: its POSIX path from `outputDir`, the git blob SHA-1 of its bytes, and how many bytes it has. */
export interface BuiltFile {
  readonly path: string;
  readonly sha: string;
  readonly size: number;
}
