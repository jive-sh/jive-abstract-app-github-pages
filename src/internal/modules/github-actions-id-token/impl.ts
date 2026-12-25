import { Effect, Redacted, Schema, SchemaIssue, flow, pipe } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { implementing, type EffectGen } from "effective-modules";
import { appGithubPagesModules } from "../index";
import type { IdTokenRequest, IGithubActionsIdToken } from "./interface";

const formatSchemaError = SchemaIssue.makeFormatterDefault();

/** GitHub's answer to the request: `{"value":"<the ID token>"}`. */
const IdTokenAnswer = Schema.Struct({ value: Schema.NonEmptyString });

export class GithubActionsIdTokenImpl extends implementing(appGithubPagesModules.GithubActionsIdToken).uses(HttpClient.HttpClient) implements IGithubActionsIdToken {
  *issue(input: { readonly request: IdTokenRequest; readonly audience: string }): EffectGen<Redacted.Redacted<string>, string> {
    const { request, audience } = input;
    const url = yield* Effect.try({
      try: () => {
        const parsed = new URL(request.url);
        parsed.searchParams.set("audience", audience);
        return parsed.href;
      },
      catch: () => "ACTIONS_ID_TOKEN_REQUEST_URL is not a URL",
    });
    const response = yield* pipe(
      HttpClientRequest.get(url),
      HttpClientRequest.bearerToken(Redacted.value(request.token)),
      (authorized) => this.getDependency(HttpClient.HttpClient).execute(authorized),
      Effect.mapError((e) => `Cannot ask GitHub for the job's ID token for ${audience}: ${e.message}`),
    );
    if (response.status !== 200) return yield* Effect.fail(`GitHub refused the job's ID token for ${audience} with HTTP ${response.status}`);
    const answer = yield* pipe(
      response.json,
      Effect.mapError(() => `GitHub answered the ID token request for ${audience} with a body that is not JSON`),
      Effect.flatMap(flow(
        Schema.decodeUnknownEffect(IdTokenAnswer),
        Effect.mapError((e) => `GitHub's ID token answer for ${audience} is not {"value": <token>}: ${formatSchemaError(e.issue)}`),
      )),
    );
    return Redacted.make(answer.value);
  }
}
