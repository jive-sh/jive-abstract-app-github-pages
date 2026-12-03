import type { EffectGen } from "effective-modules";
import type { IdTokenRequest } from "../github-actions-id-token/interface";
import type { OrganizationServer } from "../organization-directory/interface";

/** How far GitHub Pages is with a published revision of the publishing branch. */
export type SitePublication =
  | { readonly status: "building" }
  | { readonly status: "served" }
  | { readonly status: "failed"; readonly reason: string };

/**
 * The organization's server publishing the job's own repository's site through its GitHub Pages connector. The
 * connector holds the GitHub sign-in sealed and does the writing, so the job holds no credential that can push; the
 * server decides from the job's ID token which site that is, never from what the job sends.
 */
export interface IOrganizationSites {
  /**
   * Hands the server the site, a gzipped tar whose root is the site's root, and has it make the publishing branch
   * hold exactly those files. Answers the branch's commit that holds them, whose build GitHub Pages starts.
   */
  publish(input: {
    readonly server: OrganizationServer;
    readonly idTokenRequest: IdTokenRequest;
    readonly archive: Uint8Array;
    readonly message: string;
  }): EffectGen<string, string>;
  /** Whether GitHub Pages has built and serves the published commit `revision` yet. */
  publication(input: {
    readonly server: OrganizationServer;
    readonly idTokenRequest: IdTokenRequest;
    readonly revision: string;
  }): EffectGen<SitePublication, string>;
}
