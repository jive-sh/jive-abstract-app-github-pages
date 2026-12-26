import { Config, Effect, Schema, pipe } from "effect";
import type { EffectGen } from "effective-modules";
import type { IdTokenRequest } from "../modules/github-actions-id-token/interface";

const REQUEST_URL = "ACTIONS_ID_TOKEN_REQUEST_URL";
const REQUEST_TOKEN = "ACTIONS_ID_TOKEN_REQUEST_TOKEN";

const IdTokenVariables = Config.all({
  url: Config.NonEmptyString(REQUEST_URL),
  token: Config.schema(Schema.Redacted(Schema.NonEmptyString), REQUEST_TOKEN),
});

/**
 * How the deploy job asks GitHub for its ID token, from the variables GitHub sets in a job granted `id-token: write`.
 * Read once, at the hook's boundary; the request token is passed on as a `Redacted` value so it never reaches a log.
 */
export function* readIdTokenRequest(): EffectGen<IdTokenRequest, string> {
  return yield* pipe(
    IdTokenVariables,
    Effect.mapError(
      () =>
        `${REQUEST_URL} and ${REQUEST_TOKEN} are not set, so this job can't ask GitHub for its ID token. GitHub sets them ` +
        `in a job granted id-token: write, as Jive's shared pipeline grants its deploy job; the deploy runs only there`,
    ),
  );
}
