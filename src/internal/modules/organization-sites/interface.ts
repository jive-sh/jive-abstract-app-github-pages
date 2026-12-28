import type { Option, Redacted } from "effect";
import type { EffectGen } from "effective-modules";

/** How far GitHub Pages is with a published revision of the publishing branch. */
export type SitePublication = { readonly status: "building" } | { readonly status: "served" } | { readonly status: "failed"; readonly reason: string };

/** Ephemeral single-repository SSH deploy grant issued directly from the organization's server via `jive org`. */
export interface PagesDeployGrant {
  /** The organization server's connector connection ID (`<mount>:<componentConnection>`) providing `static-site-host.site`. */
  readonly connection: string;
  /** Optional connection ref (`<connector>.<id>`) to pass via `--connector` on follow-up `jive org ... on` calls. */
  readonly maybeConnectorRef: Option.Option<string>;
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
 * Talks directly to the organization's server via `jive org <organization> issue` and `jive org <organization> on`
 * using GitHub Actions OIDC, with zero calls to `@jive-sh/server`.
 */
export interface IOrganizationSites {
  /**
   * Requests an ephemeral single-repository SSH deploy key for `static-site-host.site` `"publish"` via
   * `jive org <organization> issue static-site-host.site publish --instance <repository>`.
   */
  issueDeployKey(input: { readonly organization: string; readonly repository: string }): EffectGen<PagesDeployGrant, string>;
  /**
   * Checks whether GitHub Pages has built and serves `revision` via
   * `jive org <organization> on static-site-host.site publication --id <repository> --revision <revision>`.
   */
  publication(input: {
    readonly organization: string;
    readonly maybeConnectorRef: Option.Option<string>;
    readonly repository: string;
    readonly revision: string;
  }): EffectGen<SitePublication, string>;
}
