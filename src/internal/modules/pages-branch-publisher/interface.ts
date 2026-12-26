import type { Redacted } from "effect";
import type { EffectGen } from "effective-modules";

/** Inputs for committing a built static site and pushing it directly to the publishing branch over SSH. */
export interface PublishBranchInput {
  /** Directory holding the built static site (`index.html`, `.nojekyll`, optional `CNAME`, and site assets). */
  readonly outputDir: string;
  /** Validated relative POSIX file paths inside `outputDir` to commit. */
  readonly files: ReadonlyArray<string>;
  /** Target GitHub repository (`<owner>/<name>`), verified against the deploying repository. */
  readonly repository: string;
  /** Target publishing branch (e.g. `gh-pages`), never `main`, `master`, or `sourceBranch`. */
  readonly branch: string;
  /** Branch whose push triggered this deploy; refused as a publishing target. */
  readonly sourceBranch: string;
  /** Ephemeral single-repository OpenSSH private deploy key issued by the organization's server. */
  readonly deployKey: Redacted.Redacted<string>;
  /** Commit message recording the deployed repository, source commit SHA, and environment. */
  readonly message: string;
}

/**
 * Stages the built static site in an isolated temporary Git repository and pushes a single clean commit to the target
 * publishing branch using the ephemeral SSH deploy key, deleting the key file and temporary directory on every exit.
 */
export interface IPagesBranchPublisher {
  /** Pushes the built site to `branch` on `repository` and returns the pushed 40-character Git commit SHA. */
  publish(input: PublishBranchInput): EffectGen<string, string>;
}
