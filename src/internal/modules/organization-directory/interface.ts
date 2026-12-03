import type { EffectGen } from "effective-modules";
import type { IdTokenRequest } from "../github-actions-id-token/interface";

/** A Jive organization's own Convex server, where its connectors are installed. */
export interface OrganizationServer {
  /** The organization's name on Jive, e.g. "jive-sh". */
  readonly organization: string;
  /** Its Convex API address, as Jive recorded it when the organization was created. */
  readonly url: string;
}

/** Jive's main server (`@jive-sh/server`), which records where each organization's server is. */
export interface IOrganizationDirectory {
  /**
   * The server of `organization`, read with the deploy job's ID token, so Jive answers only a job of Jive's shared
   * pipeline on `main`, after a push or a manual run, in a repository of that organization.
   */
  serverOf(input: { readonly organization: string; readonly idTokenRequest: IdTokenRequest }): EffectGen<OrganizationServer, string>;
}
