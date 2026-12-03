import type { Redacted } from "effect";
import type { EffectGen } from "effective-modules";

/**
 * What a job needs to ask GitHub for its ID token: GitHub sets `ACTIONS_ID_TOKEN_REQUEST_URL` and
 * `ACTIONS_ID_TOKEN_REQUEST_TOKEN` in a job granted `id-token: write`, as the shared pipeline's deploy job is
 * (https://docs.github.com/en/actions/reference/security/oidc#methods-for-requesting-the-oidc-token).
 */
export interface IdTokenRequest {
  readonly url: string;
  readonly token: Redacted.Redacted<string>;
}

/** The job's GitHub Actions ID token, which tells a server which repository, workflow, ref and event the job runs. */
export interface IGithubActionsIdToken {
  /**
   * A fresh ID token naming `audience`, so a server that trusts only its own audience accepts it and no other server
   * would. It lasts minutes, so each call to a server asks for its own.
   */
  issue(input: { readonly request: IdTokenRequest; readonly audience: string }): EffectGen<Redacted.Redacted<string>, string>;
}
