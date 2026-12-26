import type { Redacted } from "effect";
import type { EffectGen } from "effective-modules";
import type { IdTokenRequest } from "../github-actions-id-token/interface";
import type { OrganizationServer } from "../organization-directory/interface";

/** How far GitHub Pages is with a published revision of the publishing branch. */
export type SitePublication = { readonly status: "building" } | { readonly status: "served" } | { readonly status: "failed"; readonly reason: string };

/** Ephemeral single-repository SSH deploy grant issued through the organization server's generic connector routes. */
export interface PagesDeployGrant {
  /** The organization server's connector connection ID (`<mount>:<componentConnection>`) providing `static-site-host.site`. */
  readonly connection: string;
  /** The connector component module exposing `publication` (typically `"sites"`). */
  readonly module: string;
  /** The ephemeral OpenSSH private deploy key; redacted so it never leaks into logs or error strings. */
  readonly deployKey: Redacted.Redacted<string>;
  /** Canonical `<owner>/<name>` repository returned by the connector and verified against the deploying repository. */
  readonly repository: string;
  /** Target publishing branch returned by the connector (e.g. `"gh-pages"`). */
  readonly branch: string;
  /** Unix timestamp (ms) when the connector automatically revokes the deploy key. */
  readonly expiresAt: number;
}

/**
 * The organization's server issuing an ephemeral single-repository deploy key and reporting GitHub Pages build status
 * through Jive's generic connector CI endpoints (`/ci/connectors/discover`, `/ci/connectors/issue`, and
 * `/ci/connectors/call`). The organization's GitHub connector holds the GitHub sign-in sealed and mints a short-lived
 * single-repo deploy key for the verified deploy job, without involving Convex `_storage`.
 */
export interface IOrganizationSites {
  /**
   * Resolves the organization's `static-site-host.site` connection and requests an ephemeral single-repository SSH
   * deploy key for `site` `"publish"`.
   */
  issueDeployKey(input: {
    readonly server: OrganizationServer;
    readonly idTokenRequest: IdTokenRequest;
    readonly repository: string;
  }): EffectGen<PagesDeployGrant, string>;
  /** Whether GitHub Pages has built and serves the pushed commit `revision` yet, via `sites.publication`. */
  publication(input: {
    readonly server: OrganizationServer;
    readonly idTokenRequest: IdTokenRequest;
    readonly connection: string;
    readonly module: string;
    readonly repository: string;
    readonly revision: string;
  }): EffectGen<SitePublication, string>;
}
