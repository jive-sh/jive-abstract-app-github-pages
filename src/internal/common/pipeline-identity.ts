import { Config, Effect, Schema, pipe } from "effect";
import type { EffectGen } from "effective-modules";

const REQUEST_URL = "ACTIONS_ID_TOKEN_REQUEST_URL";
const REQUEST_TOKEN = "ACTIONS_ID_TOKEN_REQUEST_TOKEN";

/**
 * Fails unless GitHub lets this job ask for its ID token: Jive's command line acts as the job only with one, and the
 * job's own signed claims are what the organization's server allows a publish on. Checked once, at the hook's boundary,
 * so a deploy run anywhere else fails before anything is read or written.
 */
export function* requirePipelineIdentity(): EffectGen<void, string> {
  yield* pipe(
    // The request token is read only as a Redacted value, so it never reaches a log.
    Config.all([Config.NonEmptyString(REQUEST_URL), Config.schema(Schema.Redacted(Schema.NonEmptyString), REQUEST_TOKEN)]),
    Effect.mapError(
      () =>
        `${REQUEST_URL} and ${REQUEST_TOKEN} are not set, so this job can't ask GitHub for its ID token. GitHub sets them ` +
        `in a job granted id-token: write, as Jive's shared pipeline grants its deploy job; the deploy runs only there`,
    ),
  );
}
