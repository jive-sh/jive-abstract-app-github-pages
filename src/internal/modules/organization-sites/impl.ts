import { Array as Arr, Effect, Option, Record, Redacted, Result, Schema, pipe } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { implementing, type EffectGen } from "effective-modules";
import { type AnswerSchema, decodeJsonBody } from "../../common/server-answer";
import { appGithubPagesModules } from "../index";
import type { IdTokenRequest } from "../github-actions-id-token/interface";
import type { OrganizationServer } from "../organization-directory/interface";
import { validatePagesBranch, validatePagesRepository } from "../pages-branch-publisher/validation";
import type { IOrganizationSites, PagesDeployGrant, SitePublication } from "./interface";

/**
 * The audience an organization's server trusts a GitHub Actions ID token for, so a token made for one organization's
 * server opens no other, and none made for Jive's main server opens this one.
 */
export const organizationServerAudience = (organization: string): string => `jive-organization:${organization}`;

/** Generic CI connector routes on the organization's Convex HTTP Actions host. */
export const CONNECTOR_ROUTES = {
  discover: "/ci/connectors/discover",
  issue: "/ci/connectors/issue",
  call: "/ci/connectors/call",
} as const;

export const STATIC_SITE_PROVIDER = "static-site-host";
export const SITE_RESOURCE_TYPE = "site";
export const SITE_PUBLISH_PERMISSION = "publish";
export const SITES_MODULE = "sites";
export const PUBLICATION_FUNCTION = "publication";

function httpActionsOrigin(url: string): string {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port || !/^[a-z0-9-]+\.convex\.(cloud|site)$/.test(parsed.hostname)) {
    throw new Error("Expected a hosted Convex deployment URL");
  }
  parsed.hostname = parsed.hostname.replace(/\.cloud$/, ".site");
  return parsed.origin;
}

const Refused = Schema.Struct({
  status: Schema.Literal("refused"),
  reason: Schema.String,
});

const EnabledResource = Schema.Struct({
  provider: Schema.NonEmptyString,
  resourceType: Schema.NonEmptyString,
});

const DiscoveredConnection = Schema.Struct({
  connectionId: Schema.NonEmptyString,
  enabled: Schema.Array(EnabledResource),
});

const DiscoveredResourceType = Schema.Struct({
  name: Schema.NonEmptyString,
  module: Schema.String,
});

const DiscoveredProvider = Schema.Struct({
  provider: Schema.NonEmptyString,
  resourceTypes: Schema.Array(DiscoveredResourceType),
});

const DiscoveredConnector = Schema.Struct({
  providers: Schema.Array(DiscoveredProvider),
  connections: Schema.Array(DiscoveredConnection),
});

const ProviderDefault = Schema.Struct({
  connectionId: Schema.NonEmptyString,
});

const DiscoveredBinding = Schema.Struct({
  scopeKind: Schema.Literals(["repository", "workflow"]),
  scopeId: Schema.NonEmptyString,
  provider: Schema.NonEmptyString,
  resource: Schema.OptionFromOptionalKey(Schema.NonEmptyString),
  connectionId: Schema.NonEmptyString,
});

const DiscoveredCatalog = Schema.Struct({
  status: Schema.Literal("discovered"),
  connectors: Schema.Array(DiscoveredConnector),
  defaults: Schema.Record(Schema.String, ProviderDefault),
  bindings: Schema.Array(DiscoveredBinding),
});
type DiscoveredCatalog = typeof DiscoveredCatalog.Type;

const DiscoverAnswer = Schema.Union([DiscoveredCatalog, Refused]);

const IssueAnswer = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("issued"),
    variables: Schema.Struct({
      GITHUB_PAGES_DEPLOY_KEY: Schema.NonEmptyString,
      GITHUB_PAGES_REPOSITORY: Schema.NonEmptyString,
      GITHUB_PAGES_BRANCH: Schema.NonEmptyString,
    }),
    expiresAt: Schema.Finite,
  }),
  Refused,
]);

const PublicationAnswer = Schema.Union([
  Schema.Struct({ status: Schema.Literal("building") }),
  Schema.Struct({ status: Schema.Literal("served") }),
  Schema.Struct({ status: Schema.Literal("failed"), reason: Schema.String }),
  Schema.Struct({ status: Schema.Literal("missing") }),
  Refused,
]);

interface ResolvedSiteConnection {
  readonly connection: string;
  readonly module: string;
}

/**
 * Resolves the organization's `static-site-host.site` connection from `/ci/connectors/discover` using the server's
 * precedence: repository binding, then provider default, then the sole active `static-site-host.site` connection.
 */
function resolveSiteConnection(input: { readonly organization: string; readonly catalog: DiscoveredCatalog }): Result.Result<ResolvedSiteConnection, string> {
  const { organization, catalog } = input;
  const active = new Map<string, ResolvedSiteConnection>();
  for (const connector of catalog.connectors) {
    const maybeSiteType = pipe(
      Arr.findFirst(connector.providers, ({ provider }) => provider === STATIC_SITE_PROVIDER),
      Option.flatMap(({ resourceTypes }) => Arr.findFirst(resourceTypes, ({ name }) => name === SITE_RESOURCE_TYPE)),
    );
    if (Option.isNone(maybeSiteType)) continue;
    const module = maybeSiteType.value.module.length > 0 ? maybeSiteType.value.module : SITES_MODULE;
    for (const connection of connector.connections) {
      const enabledForSites =
        connection.enabled.length === 0 ||
        connection.enabled.some(({ provider, resourceType }) => provider === STATIC_SITE_PROVIDER && resourceType === SITE_RESOURCE_TYPE);
      if (enabledForSites) {
        active.set(connection.connectionId, {
          connection: connection.connectionId,
          module,
        });
      }
    }
  }

  const repositoryBindings = catalog.bindings
    .filter(
      (binding) =>
        binding.scopeKind === "repository" &&
        binding.provider === STATIC_SITE_PROVIDER &&
        (Option.isNone(binding.resource) || Option.contains(binding.resource, SITE_RESOURCE_TYPE)),
    )
    .sort((left, right) => {
      const leftExact = Option.contains(left.resource, SITE_RESOURCE_TYPE) ? 0 : 1;
      const rightExact = Option.contains(right.resource, SITE_RESOURCE_TYPE) ? 0 : 1;
      return leftExact - rightExact;
    });

  const maybeFirstBinding = Arr.head(repositoryBindings);
  if (Option.isSome(maybeFirstBinding)) {
    const maybeBound = Option.fromUndefinedOr(active.get(maybeFirstBinding.value.connectionId));
    return Option.isSome(maybeBound)
      ? Result.succeed(maybeBound.value)
      : Result.fail(
          `${organization}'s server binds ${maybeFirstBinding.value.connectionId} for ${STATIC_SITE_PROVIDER}.${SITE_RESOURCE_TYPE}, but it is not an active site connection`,
        );
  }

  const maybeDefault = pipe(
    Record.get(catalog.defaults, STATIC_SITE_PROVIDER),
    Option.flatMap(({ connectionId }) => Option.fromUndefinedOr(active.get(connectionId))),
  );
  if (Option.isSome(maybeDefault)) return Result.succeed(maybeDefault.value);

  const candidates = [...active.values()];
  if (candidates.length === 1) return Result.succeed(Option.getOrThrow(Arr.head(candidates)));
  if (candidates.length > 1) {
    return Result.fail(`${organization}'s server has multiple active ${STATIC_SITE_PROVIDER} connections; configure a default or repository binding`);
  }
  return Result.fail(`${organization}'s server has no active ${STATIC_SITE_PROVIDER} connection for publishing sites`);
}

export class OrganizationSitesImpl
  extends implementing(appGithubPagesModules.OrganizationSites).uses(appGithubPagesModules.GithubActionsIdToken, HttpClient.HttpClient)
  implements IOrganizationSites
{
  *issueDeployKey(input: {
    readonly server: OrganizationServer;
    readonly idTokenRequest: IdTokenRequest;
    readonly repository: string;
  }): EffectGen<PagesDeployGrant, string> {
    const { server, idTokenRequest } = input;
    const expectedRepository = yield* Effect.fromResult(validatePagesRepository(input.repository));
    const discovered = yield* this.call({
      server,
      idTokenRequest,
      path: CONNECTOR_ROUTES.discover,
      args: {},
      answer: DiscoverAnswer,
    });
    if (discovered.status === "refused") {
      return yield* Effect.fail(
        this.refusal({
          server,
          doing: "discovering the site connection",
          reason: discovered.reason,
        }),
      );
    }
    const resolved = yield* Effect.fromResult(
      resolveSiteConnection({
        organization: server.organization,
        catalog: discovered,
      }),
    );

    const issued = yield* this.call({
      server,
      idTokenRequest,
      path: CONNECTOR_ROUTES.issue,
      args: {
        connection: resolved.connection,
        grant: {
          resourceType: SITE_RESOURCE_TYPE,
          instance: expectedRepository,
          permission: SITE_PUBLISH_PERMISSION,
        },
      },
      answer: IssueAnswer,
    });
    if (issued.status === "refused") {
      return yield* Effect.fail(
        this.refusal({
          server,
          doing: "issuing a GitHub Pages deploy key",
          reason: issued.reason,
        }),
      );
    }

    const deployKey = Redacted.make(issued.variables.GITHUB_PAGES_DEPLOY_KEY);
    const issuedRepository = yield* Effect.fromResult(validatePagesRepository(issued.variables.GITHUB_PAGES_REPOSITORY));
    if (issuedRepository.toLowerCase() !== expectedRepository.toLowerCase()) {
      return yield* Effect.fail(`${server.organization}'s server issued a deploy key for "${issuedRepository}", not "${expectedRepository}"`);
    }
    const branch = yield* Effect.fromResult(
      validatePagesBranch({
        branch: issued.variables.GITHUB_PAGES_BRANCH,
        maybeSourceBranch: Option.none(),
      }),
    );
    return {
      connection: resolved.connection,
      module: resolved.module,
      deployKey,
      repository: issuedRepository,
      branch,
      expiresAt: issued.expiresAt,
    };
  }

  *publication(input: {
    readonly server: OrganizationServer;
    readonly idTokenRequest: IdTokenRequest;
    readonly connection: string;
    readonly module: string;
    readonly repository: string;
    readonly revision: string;
  }): EffectGen<SitePublication, string> {
    const { server, idTokenRequest, connection, module, repository, revision } = input;
    const publication = yield* this.call({
      server,
      idTokenRequest,
      path: CONNECTOR_ROUTES.call,
      args: {
        connection,
        module,
        function: PUBLICATION_FUNCTION,
        args: { id: repository, revision },
      },
      answer: PublicationAnswer,
    });
    if (publication.status === "refused") {
      return yield* Effect.fail(
        this.refusal({
          server,
          doing: `whether GitHub Pages serves ${revision}`,
          reason: publication.reason,
        }),
      );
    }
    if (publication.status === "missing") {
      return yield* Effect.fail(`${server.organization}'s server reports no GitHub Pages site for ${repository}`);
    }
    return publication;
  }

  /** Each call gets a fresh ID token for the organization's server, since one lasts minutes and a build can take ten. */
  private *call<S extends AnswerSchema>(input: {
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
    const bearer = yield* GithubActionsIdToken.issue({
      request: idTokenRequest,
      audience: organizationServerAudience(server.organization),
    });
    const what = `${path} on ${origin}`;
    const request = yield* HttpClientRequest.post(new URL(path, origin)).pipe(
      HttpClientRequest.bearerToken(Redacted.value(bearer)),
      HttpClientRequest.bodyJson(args),
      Effect.mapError(() => `Cannot encode the request to ${what}`),
    );
    const response = yield* this.getDependency(HttpClient.HttpClient)
      .execute(request)
      .pipe(
        Effect.provideService(FetchHttpClient.RequestInit, {
          redirect: "manual",
        }),
        Effect.mapError(() => `Cannot reach ${what}`),
      );
    if (response.status !== 200) {
      const rejection = `${what} answered HTTP ${response.status}`;
      // The statuses the server's CI gate refuses a job with, saying why in the body.
      if (![400, 401, 403].includes(response.status)) return yield* Effect.fail(rejection);
      const { reason } = yield* decodeJsonBody({
        response,
        schema: Refused,
        notJson: `${rejection} with a body that is not JSON`,
        wrongShape: () => `${rejection} in a shape this abstract doesn't read`,
      });
      return yield* Effect.fail(`${rejection}: ${reason}`);
    }
    return yield* decodeJsonBody({
      response,
      schema: answer,
      notJson: `${what} answered a body that is not JSON`,
      wrongShape: () => `${what} answered in a shape this abstract doesn't read`,
    });
  }

  private refusal(input: { readonly server: OrganizationServer; readonly doing: string; readonly reason: string }): string {
    return `${input.server.organization}'s server refused ${input.doing}: ${input.reason}`;
  }
}
