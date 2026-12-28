import type { Option } from "effect";
import type { EffectGen } from "effective-modules";

/** A site of a Jive organization's static site host: `owner/name`, the repository it is published from. */
export interface SiteAddress {
  readonly organization: string;
  readonly site: string;
}

/** A file of a site: its path from the site's root, and the git blob SHA-1 of its bytes. */
export interface SiteBlob {
  readonly path: string;
  readonly sha: string;
}

/** How far the host is with a published revision. */
export type SitePublication = { readonly status: "building" } | { readonly status: "served" } | { readonly status: "failed"; readonly reason: string };

/**
 * The organization's `static-site-host.site` resource, through its connector (`jive-resource-provider-static-site-host`).
 * A site the host has no record of fails, naming the organization deploy that sets it up.
 */
export interface IStaticSiteHost {
  /** The revision the site serves now and its files; none before the first publish. */
  publishedFiles(site: SiteAddress): EffectGen<{ readonly maybeHead: Option.Option<string>; readonly files: ReadonlyArray<SiteBlob> }, string>;
  /** Gives the host these files' contents, within one call's limits, failing unless it answers each file's own blob. */
  stageFiles(site: SiteAddress, files: ReadonlyArray<{ readonly path: string; readonly bytes: Uint8Array }>): EffectGen<void, string>;
  /**
   * Makes the site serve exactly `files`, only while it still serves `maybeExpectedHead` (none: nothing yet), and
   * answers the revision that serves them.
   */
  publish(
    site: SiteAddress,
    input: { readonly files: ReadonlyArray<SiteBlob>; readonly message: string; readonly maybeExpectedHead: Option.Option<string> },
  ): EffectGen<string, string>;
  /** Whether the host serves `revision` yet. */
  publication(site: SiteAddress, revision: string): EffectGen<SitePublication, string>;
}
