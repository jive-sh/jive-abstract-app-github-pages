import { Effect, Option, Redacted, Schema, pipe } from "effect";
import { HttpClient, HttpClientRequest, type HttpClientResponse } from "effect/http";
import { convexSiteUrl, convexUrl } from "@jive-sh/server-client";
import { implementing, type EffectGen } from "effective-modules";
import { OSPlatform } from "jive-abstract-library";
import { appGithubPagesModules } from "../index";
import type { IJiveSites, PipelineSession, SitePublication } from "./interface";

/** The audience the job's ID token names, which the server holds it to. */
export const JIVE_API_AUDIENCE = "https://api.jive.sh";

/**
 * GitHub Actions gives a job permitted `id-token: write` these two variables, and answers a GET of the URL, with the
 * audience appended and the request token as a bearer, with `{ value: <ID token> }`
 * (https://docs.github.com/en/actions/reference/security/oidc#methods-for-requesting-the-oidc-token).
 */
const REQUEST_URL_VARIABLE = "ACTIONS_ID_TOKEN_REQUEST_URL";
const REQUEST_TOKEN_VARIABLE = "ACTIONS_ID_TOKEN_REQUEST_TOKEN";

const IdTokenAnswer = Schema.Struct({ value: Schema.NonEmptyString });
const Refused = Schema.Struct({ status: Schema.Literal("refused"), reason: Schema.String });
const Missing = Schema.Struct({ status: Schema.Literal("missing") });
const ConvexAnswer = Schema.Union([
  Schema.Struct({ status: Schema.Literal("success"), value: Schema.Unknown }),
  Schema.Struct({ status: Schema.Literal("error"), errorMessage: Schema.String }),
]);
const SignInAnswer = Schema.Union([Schema.Struct({ status: Schema.Literal("signedIn"), sessionToken: Schema.NonEmptyString }), Refused]);
const UploadAnswer = Schema.Union([Schema.Struct({ status: Schema.Literal("uploaded"), archiveId: Schema.NonEmptyString }), Refused]);
const PublishAnswer = Schema.Union([Schema.Struct({ status: Schema.Literal("published"), revision: Schema.NonEmptyString }), Missing, Refused]);
const PublicationAnswer = Schema.Union([
  Schema.Struct({ status: Schema.Literal("building") }),
  Schema.Struct({ status: Schema.Literal("served") }),
  Schema.Struct({ status: Schema.Literal("failed"), reason: Schema.String }),
  Missing,
  Refused,
]);

export class JiveSitesImpl extends implementing(appGithubPagesModules.JiveSites).uses(OSPlatform, HttpClient.HttpClient) implements IJiveSites {
  *signIn(): EffectGen<PipelineSession, string> {
    const idToken = yield* this.idToken();
    const answer = yield* this.action({ path: "pipelineSessions:signIn", args: {}, maybeBearer: Option.some(idToken), answer: SignInAnswer });
    if (answer.status === "refused") return yield* Effect.fail(`Jive refused to sign this job in: ${answer.reason}`);
    return { sessionToken: Redacted.make(answer.sessionToken) };
  }

  *upload(input: { readonly session: PipelineSession; readonly archive: Uint8Array<ArrayBuffer> }): EffectGen<string, string> {
    const call = "POST /site-archives";
    const response = yield* this.send({ call, request: pipe(
      HttpClientRequest.post(`${convexSiteUrl}/site-archives`),
      HttpClientRequest.bearerToken(Redacted.value(input.session.sessionToken)),
      HttpClientRequest.bodyUint8Array(input.archive, "application/gzip"),
    ) });
    const answer = yield* this.decode({ call, response, schema: UploadAnswer });
    if (answer.status === "refused") return yield* Effect.fail(`Jive refused the site's archive: ${answer.reason}`);
    return answer.archiveId;
  }

  *publish(input: { readonly session: PipelineSession; readonly archiveId: string; readonly message: string }): EffectGen<string, string> {
    const args = { sessionToken: Redacted.value(input.session.sessionToken), archiveId: input.archiveId, message: input.message };
    const answer = yield* this.action({ path: "sites:publish", args, maybeBearer: Option.none(), answer: PublishAnswer });
    if (answer.status === "missing") return yield* Effect.fail("this repository has no GitHub Pages site, so GitHub would serve nothing of it; nothing was published");
    if (answer.status === "refused") return yield* Effect.fail(`Jive did not publish the site: ${answer.reason}`);
    return answer.revision;
  }

  *publication(input: { readonly session: PipelineSession; readonly revision: string }): EffectGen<SitePublication, string> {
    const args = { sessionToken: Redacted.value(input.session.sessionToken), revision: input.revision };
    const answer = yield* this.action({ path: "sites:publication", args, maybeBearer: Option.none(), answer: PublicationAnswer });
    if (answer.status === "missing") return yield* Effect.fail("this repository has no GitHub Pages site any more");
    if (answer.status === "refused") return yield* Effect.fail(`Jive did not say whether the site is served: ${answer.reason}`);
    return answer;
  }

  private *idToken(): EffectGen<Redacted.Redacted<string>, string> {
    const maybeUrl = yield* this.dependencies.OSPlatform.readEnv(REQUEST_URL_VARIABLE);
    const maybeToken = yield* this.dependencies.OSPlatform.readEnv(REQUEST_TOKEN_VARIABLE);
    if (Option.isNone(maybeUrl) || Option.isNone(maybeToken)) {
      return yield* Effect.fail(`${REQUEST_URL_VARIABLE} and ${REQUEST_TOKEN_VARIABLE} are not set: the deploy signs in to Jive with the GitHub Actions ID token of a job with the id-token: write permission, which Jive's shared pipeline gives its deploy job`);
    }
    const call = "GitHub's ID token service";
    const url = new URL(maybeUrl.value);
    url.searchParams.set("audience", JIVE_API_AUDIENCE);
    const response = yield* this.send({ call, request: pipe(HttpClientRequest.get(url), HttpClientRequest.bearerToken(maybeToken.value)) });
    return Redacted.make((yield* this.decode({ call, response, schema: IdTokenAnswer })).value);
  }

  /** One Convex action over its HTTP API. */
  private *action<S extends Schema.Top & { readonly DecodingServices: never }>(input: {
    readonly path: string;
    readonly args: Readonly<Record<string, unknown>>;
    readonly maybeBearer: Option.Option<Redacted.Redacted<string>>;
    readonly answer: S;
  }): EffectGen<S["Type"], string> {
    const request = pipe(
      HttpClientRequest.post(`${convexUrl}/api/action`),
      HttpClientRequest.bodyJsonUnsafe({ path: input.path, args: input.args, format: "json" }),
      (unsigned) => Option.isSome(input.maybeBearer) ? HttpClientRequest.bearerToken(unsigned, Redacted.value(input.maybeBearer.value)) : unsigned,
    );
    const response = yield* this.send({ call: input.path, request });
    const answer = yield* this.decode({ call: input.path, response, schema: ConvexAnswer });
    if (answer.status === "error") return yield* Effect.fail(`${input.path} failed: ${answer.errorMessage}`);
    return yield* pipe(Schema.decodeUnknownEffect(input.answer)(answer.value), Effect.mapError(() => `${input.path} answered in an unexpected shape`));
  }

  /** The error names what failed and never the request, whose headers and body hold the tokens. */
  private *send(input: { readonly call: string; readonly request: HttpClientRequest.HttpClientRequest }): EffectGen<HttpClientResponse.HttpClientResponse, string> {
    return yield* pipe(
      this.getDependency(HttpClient.HttpClient).execute(input.request),
      Effect.mapError((e) => `${input.call} could not be reached: ${e.reason._tag}`),
    );
  }

  private *decode<S extends Schema.Top & { readonly DecodingServices: never }>(input: { readonly call: string; readonly response: HttpClientResponse.HttpClientResponse; readonly schema: S }): EffectGen<S["Type"], string> {
    const { call, response } = input;
    const body = yield* pipe(response.json, Effect.mapError(() => `${call} answered HTTP ${response.status} without JSON`));
    // Not the decode error itself: it quotes the body, which can hold a token.
    return yield* pipe(Schema.decodeUnknownEffect(input.schema)(body), Effect.mapError(() => `${call} answered HTTP ${response.status} in an unexpected shape`));
  }
}
