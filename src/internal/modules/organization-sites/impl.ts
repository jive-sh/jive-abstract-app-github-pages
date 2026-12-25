import { Effect, Redacted, Schema, flow, pipe } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { implementing, type EffectGen } from "effective-modules";
import { appGithubPagesModules } from "../index";
import type { IdTokenRequest } from "../github-actions-id-token/interface";
import type { OrganizationServer } from "../organization-directory/interface";
import type { IOrganizationSites, SitePublication } from "./interface";

/**
 * The audience an organization's server trusts a GitHub Actions ID token for, so a token made for one organization's
 * server opens no other, and none made for Jive's main server opens this one.
 */
export const organizationServerAudience = (organization: string): string => `jive-organization:${organization}`;

/** The organization server's Pages routes for deploy jobs of Jive's shared pipeline. */
export const PIPELINE_SITES = {
  archiveUploadUrl: "/ci/pages/archive-upload-url",
  publish: "/ci/pages/publish",
  publication: "/ci/pages/publication",
} as const;

function httpActionsOrigin(url: string): string {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port ||
      !/^[a-z0-9-]+\.convex\.(cloud|site)$/.test(parsed.hostname)) {
    throw new Error("Expected a hosted Convex deployment URL");
  }
  parsed.hostname = parsed.hostname.replace(/\.cloud$/, ".site");
  return parsed.origin;
}

const Refused = Schema.Struct({ status: Schema.Literal("refused"), reason: Schema.String });
const UploadUrlAnswer = Schema.Union([Schema.Struct({ status: Schema.Literal("ready"), uploadUrl: Schema.NonEmptyString }), Refused]);
const PublishAnswer = Schema.Union([Schema.Struct({ status: Schema.Literal("published"), revision: Schema.NonEmptyString }), Refused]);
const PublicationAnswer = Schema.Union([
  Schema.Struct({ status: Schema.Literal("building") }),
  Schema.Struct({ status: Schema.Literal("served") }),
  Schema.Struct({ status: Schema.Literal("failed"), reason: Schema.String }),
  Refused,
]);
/** The organization server's answer after it stores the archive and binds it to the repository. */
const UploadedFile = Schema.Struct({ storageId: Schema.NonEmptyString });

export class OrganizationSitesImpl extends implementing(appGithubPagesModules.OrganizationSites)
  .uses(appGithubPagesModules.GithubActionsIdToken, HttpClient.HttpClient)
  implements IOrganizationSites {
  *publish(input: {
    readonly server: OrganizationServer;
    readonly idTokenRequest: IdTokenRequest;
    readonly archive: Uint8Array;
    readonly message: string;
  }): EffectGen<string, string> {
    const { server, idTokenRequest } = input;
    const uploadUrl = yield* this.call({ server, idTokenRequest, path: PIPELINE_SITES.archiveUploadUrl, args: {}, answer: UploadUrlAnswer });
    if (uploadUrl.status === "refused") return yield* Effect.fail(this.refusal({ server, doing: "a place to upload the site", reason: uploadUrl.reason }));
    const storageId = yield* this.upload({ server, uploadUrl: uploadUrl.uploadUrl, archive: input.archive });
    const published = yield* this.call({ server, idTokenRequest, path: PIPELINE_SITES.publish, args: { archive: storageId, message: input.message }, answer: PublishAnswer });
    if (published.status === "refused") return yield* Effect.fail(this.refusal({ server, doing: "publishing the site", reason: published.reason }));
    return published.revision;
  }

  *publication(input: { readonly server: OrganizationServer; readonly idTokenRequest: IdTokenRequest; readonly revision: string }): EffectGen<SitePublication, string> {
    const { server, idTokenRequest, revision } = input;
    const publication = yield* this.call({ server, idTokenRequest, path: PIPELINE_SITES.publication, args: { revision }, answer: PublicationAnswer });
    if (publication.status === "refused") return yield* Effect.fail(this.refusal({ server, doing: `whether GitHub Pages serves ${revision}`, reason: publication.reason }));
    return publication;
  }

  /** Each call gets a fresh ID token for the organization's server, since one lasts minutes and a build can take ten. */
  private *call<S extends Schema.Top & { readonly DecodingServices: never }>(input: {
    readonly server: OrganizationServer;
    readonly idTokenRequest: IdTokenRequest;
    readonly path: string;
    readonly args: Readonly<Record<string, unknown>>;
    readonly answer: S;
  }): EffectGen<S["Type"], string> {
    const { GithubActionsIdToken } = this.dependencies;
    const { server, idTokenRequest, path, args, answer } = input;
    const origin = yield* Effect.try({
      try: () => httpActionsOrigin(server.url),
      catch: () => `Cannot find the HTTP Actions address for ${server.organization}'s server from its recorded URL`,
    });
    const bearer = yield* GithubActionsIdToken.issue({ request: idTokenRequest, audience: organizationServerAudience(server.organization) });
    const what = `${path} on ${origin}`;
    const request = yield* HttpClientRequest.post(new URL(path, origin)).pipe(
      HttpClientRequest.bearerToken(Redacted.value(bearer)),
      HttpClientRequest.bodyJson(args),
      Effect.mapError(() => `Cannot encode the request to ${what}`),
    );
    const response = yield* this.getDependency(HttpClient.HttpClient).execute(request).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.mapError(() => `Cannot reach ${what}`),
    );
    if (response.status !== 200) {
      const rejection = `${what} answered HTTP ${response.status}`;
      // The statuses the server's CI gate refuses a job with, saying why in the body.
      if (![400, 401, 403].includes(response.status)) return yield* Effect.fail(rejection);
      const { reason } = yield* pipe(
        response.json,
        Effect.mapError(() => `${rejection} with a body that is not JSON`),
        Effect.flatMap(flow(Schema.decodeUnknownEffect(Refused), Effect.mapError(() => `${rejection} in a shape this abstract doesn't read`))),
      );
      return yield* Effect.fail(`${rejection}: ${reason}`);
    }
    return yield* pipe(
      response.json,
      Effect.mapError(() => `${what} answered a body that is not JSON`),
      Effect.flatMap(flow(Schema.decodeUnknownEffect(answer), Effect.mapError(() => `${what} answered in a shape this abstract doesn't read`))),
    );
  }

  /** The upload address is the server's one-time grant to store one file, so the request carries no token. */
  private *upload(input: { readonly server: OrganizationServer; readonly uploadUrl: string; readonly archive: Uint8Array }): EffectGen<string, string> {
    const what = `the site's archive (${input.archive.byteLength} bytes) to ${input.server.organization}'s server`;
    const response = yield* pipe(
      HttpClientRequest.post(input.uploadUrl),
      HttpClientRequest.bodyUint8Array(input.archive, "application/gzip"),
      (request) => this.getDependency(HttpClient.HttpClient).execute(request),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.mapError(() => `Cannot upload ${what}`),
    );
    if (response.status !== 200) {
      return yield* Effect.fail(`Uploading ${what} answered HTTP ${response.status}`);
    }
    const uploaded = yield* pipe(
      response.json,
      Effect.mapError(() => `Uploading ${what} answered a body that is not JSON`),
      Effect.flatMap(flow(Schema.decodeUnknownEffect(UploadedFile), Effect.mapError(() => `Uploading ${what} answered no storage id`))),
    );
    return uploaded.storageId;
  }

  private refusal(input: { readonly server: OrganizationServer; readonly doing: string; readonly reason: string }): string {
    return `${input.server.organization}'s server refused ${input.doing}: ${input.reason}`;
  }
}
