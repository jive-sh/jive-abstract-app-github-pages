import type { Redacted } from "effect";
import type { EffectGen } from "effective-modules";

/** A deploy job's session with Jive. It stays in this process: nothing writes it to a file or a log. */
export interface PipelineSession {
  readonly sessionToken: Redacted.Redacted<string>;
}

/** What GitHub has made of a published revision. */
export type SitePublication =
  | { readonly status: "building" }
  | { readonly status: "served" }
  | { readonly status: "failed"; readonly reason: string };

/**
 * @jive-sh/server's site calls. Jive's connector writes the site, so the job holds no credential of GitHub's, and it
 * names no site: Jive publishes that of the repository whose job asks. A refusal fails with Jive's reason.
 */
export interface IJiveSites {
  /** Signs this job in with its GitHub Actions ID token. */
  signIn(): EffectGen<PipelineSession, string>;
  /** Hands Jive the packed site and answers the archive's id. */
  upload(input: { readonly session: PipelineSession; readonly archive: Uint8Array<ArrayBuffer> }): EffectGen<string, string>;
  /** Publishes an uploaded archive and answers the revision it became. */
  publish(input: { readonly session: PipelineSession; readonly archiveId: string; readonly message: string }): EffectGen<string, string>;
  publication(input: { readonly session: PipelineSession; readonly revision: string }): EffectGen<SitePublication, string>;
}
