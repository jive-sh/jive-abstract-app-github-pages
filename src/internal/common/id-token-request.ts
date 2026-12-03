import { Effect, Redacted } from "effect";
import type { EffectGen } from "effective-modules";
import type { IdTokenRequest } from "../modules/github-actions-id-token/interface";

const REQUEST_URL = "ACTIONS_ID_TOKEN_REQUEST_URL";
const REQUEST_TOKEN = "ACTIONS_ID_TOKEN_REQUEST_TOKEN";

/**
 * How the deploy job asks GitHub for its ID token, from the variables GitHub sets in a job granted `id-token: write`.
 * Read once, at the hook's boundary; the request token is passed on as a `Redacted` value so it never reaches a log.
 */
export function* readIdTokenRequest(): EffectGen<IdTokenRequest, string> {
  const url = process.env[REQUEST_URL];
  const token = process.env[REQUEST_TOKEN];
  if (url === undefined || url === "" || token === undefined || token === "") {
    return yield* Effect.fail(
      `${REQUEST_URL} and ${REQUEST_TOKEN} are not set, so this job can't ask GitHub for its ID token. GitHub sets them `
      + `in a job granted id-token: write, as Jive's shared pipeline grants its deploy job; the deploy runs only there`,
    );
  }
  return { url, token: Redacted.make(token) };
}
