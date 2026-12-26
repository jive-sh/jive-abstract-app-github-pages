import { afterAll, beforeEach, describe, expect, test as buntest } from "bun:test";
import { Array as Arr, Effect, Layer, Option, Record, Redacted, Schema, pipe } from "effect";
import { FetchHttpClient } from "effect/http";
import { effunct, type EffectGen } from "effective-modules";
import { GithubActionsIdTokenImpl } from "../github-actions-id-token/impl";
import type { IdTokenRequest } from "../github-actions-id-token/interface";
import { AppGithubPagesModules, appGithubPagesModules } from "../index";
import type { OrganizationServer } from "../organization-directory/interface";
import { CONNECTOR_ROUTES, OrganizationSitesImpl } from "./impl";
import type { IOrganizationSites } from "./interface";

/**
 * A loopback server stands in for GitHub's ID token endpoint and the organization's HTTP Actions host. It records
 * requests to `/ci/connectors/discover`, `/ci/connectors/issue`, and `/ci/connectors/call` so the tests verify
 * exact JSON payloads, connection resolution, token scoping, validation, and secret-free error handling.
 */

function test(name: string, body: () => EffectGen<void, unknown, never>) {
  buntest(name, async () => {
    await Effect.runPromise(effunct(body)());
  });
}

interface Recorded {
  readonly path: string;
  readonly method: string;
  readonly maybeAuthorization: Option.Option<string>;
  readonly maybeContentType: Option.Option<string>;
  readonly body: Uint8Array;
}

type IdTokenAnswer = (audience: string) => Response;
const issuesIdToken: IdTokenAnswer = (audience) => Response.json({ value: `id-token-for ${audience}` });

let answers: Record<string, () => Response> = {};
let idTokenAnswer = issuesIdToken;
let recorded: Array<Recorded> = [];

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const url = new URL(request.url);
    const maybeAuthorization = Option.fromNullOr(request.headers.get("authorization"));
    recorded.push({
      path: url.pathname,
      method: request.method,
      maybeAuthorization,
      maybeContentType: Option.fromNullOr(request.headers.get("content-type")),
      body: new Uint8Array(await request.arrayBuffer()),
    });
    if (url.pathname === "/id-token") {
      if (!Option.contains(maybeAuthorization, "Bearer request-token")) return new Response("bad request token", { status: 401 });
      return Option.match(Option.fromNullOr(url.searchParams.get("audience")), {
        onNone: () => new Response("no audience", { status: 400 }),
        onSome: idTokenAnswer,
      });
    }
    return Option.match(Record.get(answers, `${url.pathname}${url.search}`), {
      onNone: () => new Response("not found", { status: 404 }),
      onSome: (answer) => answer(),
    });
  },
});
afterAll(() => server.stop(true));

const base = server.url.origin;
const actionsOrigin = "https://jive-sh-org.convex.site";
const idTokenRequest: IdTokenRequest = {
  url: `${base}/id-token?api-version=2.0`,
  token: Redacted.make("request-token"),
};
const organizationServer: OrganizationServer = {
  organization: "jive-sh",
  url: "https://jive-sh-org.convex.cloud",
};
const REVISION = "c0ffee0000000000000000000000000000000000";
const DEPLOY_KEY = "-----BEGIN OPENSSH PRIVATE KEY-----\nTEST_KEY_BODY_1234567890\n-----END OPENSSH PRIVATE KEY-----\n";
const EXPIRES_AT = 1798304547817;

const DEFAULT_DISCOVERED_CATALOG: {
  readonly connectors: ReadonlyArray<object>;
  readonly defaults: object;
  readonly bindings: ReadonlyArray<object>;
} = {
  connectors: [
    {
      connector: "github",
      mount: "github",
      name: "GitHub",
      schemaAvailable: true,
      providers: [
        {
          provider: "static-site-host",
          resourceTypes: [{ name: "site", module: "sites" }],
        },
      ],
      connections: [
        {
          ref: "github.default",
          connector: "github",
          id: "default",
          mount: "github",
          connectionId: "github:conn-1",
          enabled: [{ provider: "static-site-host", resourceType: "site" }],
        },
      ],
    },
  ],
  defaults: {
    "static-site-host": {
      provider: "static-site-host",
      ref: "github.default",
      connector: "github",
      id: "default",
      mount: "github",
      connectionId: "github:conn-1",
      source: "configured",
    },
  },
  bindings: [],
};

function discoveredCatalog(
  input: {
    readonly connectors: ReadonlyArray<object>;
    readonly defaults: object;
    readonly bindings: ReadonlyArray<object>;
  } = DEFAULT_DISCOVERED_CATALOG,
) {
  return {
    status: "discovered",
    organization: "jive-sh",
    canManage: false,
    connectors: input.connectors,
    defaults: input.defaults,
    bindings: input.bindings,
  };
}

beforeEach(() => {
  recorded = [];
  idTokenAnswer = issuesIdToken;
  answers = {
    [CONNECTOR_ROUTES.discover]: () => Response.json(discoveredCatalog()),
    [CONNECTOR_ROUTES.issue]: () =>
      Response.json({
        status: "issued",
        variables: {
          GITHUB_PAGES_DEPLOY_KEY: DEPLOY_KEY,
          GITHUB_PAGES_REPOSITORY: "jive-sh/docs",
          GITHUB_PAGES_BRANCH: "gh-pages",
        },
        expiresAt: EXPIRES_AT,
      }),
    [CONNECTOR_ROUTES.call]: () => Response.json({ status: "served" }),
  };
});

const layer = pipe(OrganizationSitesImpl.Layer, Layer.provideMerge(GithubActionsIdTokenImpl.Layer), Layer.provideMerge(FetchHttpClient.layer));

const loopbackFetch = Object.assign(
  (...[input, ...init]: Parameters<typeof fetch>) => {
    const url = new URL(String(input));
    if (url.origin === actionsOrigin) return fetch(new URL(url.pathname + url.search, base), ...init);
    if (url.origin === base) return fetch(url, ...init);
    throw new Error(`Unexpected request origin ${url.origin}`);
  },
  { preconnect: fetch.preconnect },
);

const run = <A>(body: (sites: IOrganizationSites) => EffectGen<A, string>) =>
  pipe(
    Effect.result(
      effunct(function* (): EffectGen<A, string, AppGithubPagesModules.OrganizationSites> {
        return yield* body(yield* appGithubPagesModules.OrganizationSites);
      })(),
    ),
    Effect.provide(layer),
    Effect.provideService(FetchHttpClient.Fetch, loopbackFetch),
  );

const issueDeployKey = (repository = "jive-sh/docs") =>
  run((sites) =>
    sites.issueDeployKey({
      server: organizationServer,
      idTokenRequest,
      repository,
    }),
  );
const publication = () =>
  run((sites) =>
    sites.publication({
      server: { ...organizationServer, url: actionsOrigin },
      idTokenRequest,
      connection: "github:conn-1",
      module: "sites",
      repository: "jive-sh/docs",
      revision: REVISION,
    }),
  );
const callsOf = (path: string) => recorded.filter((request) => request.path === path);
const ciCalls = () => recorded.filter(({ path }) => path.startsWith("/ci/connectors/"));
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const callArgs = () =>
  ciCalls().map(({ path, body }) => ({
    path,
    args: decodeJson(new TextDecoder().decode(body)),
  }));
const failsWith = (failure: string) => expect.objectContaining({ _tag: "Failure", failure });

describe("issueDeployKey", () => {
  test("discovers the static-site-host connection and requests a site publish deploy key, each with a fresh org ID token", function* () {
    const result = yield* issueDeployKey();
    if (result._tag !== "Success") throw new Error(result.failure);
    expect(result.success).toEqual({
      connection: "github:conn-1",
      module: "sites",
      deployKey: Redacted.make(DEPLOY_KEY),
      repository: "jive-sh/docs",
      branch: "gh-pages",
      expiresAt: EXPIRES_AT,
    });
    expect(Redacted.value(result.success.deployKey)).toBe(DEPLOY_KEY);
    expect(recorded.map(({ path }) => path)).toEqual(["/id-token", "/ci/connectors/discover", "/id-token", "/ci/connectors/issue"]);
    expect(callsOf("/id-token").map((call) => call.maybeAuthorization)).toEqual([Option.some("Bearer request-token"), Option.some("Bearer request-token")]);
    expect(callArgs()).toEqual([
      { path: CONNECTOR_ROUTES.discover, args: {} },
      {
        path: CONNECTOR_ROUTES.issue,
        args: {
          connection: "github:conn-1",
          grant: {
            resourceType: "site",
            instance: "jive-sh/docs",
            permission: "publish",
          },
        },
      },
    ]);
    for (const call of ciCalls()) {
      expect(call.method).toBe("POST");
      expect(call.maybeContentType).toEqual(Option.some("application/json"));
      expect(call.maybeAuthorization).toEqual(Option.some("Bearer id-token-for jive-organization:jive-sh"));
    }
  });

  test("prefers an exact repository site binding over a provider-wide binding and provider default", function* () {
    answers[CONNECTOR_ROUTES.discover] = () =>
      Response.json(
        discoveredCatalog({
          connectors: [
            {
              providers: [
                {
                  provider: "static-site-host",
                  resourceTypes: [{ name: "site", module: "sites" }],
                },
              ],
              connections: [
                {
                  connectionId: "github:default-conn",
                  enabled: [{ provider: "static-site-host", resourceType: "site" }],
                },
                {
                  connectionId: "github:repo-provider-conn",
                  enabled: [{ provider: "static-site-host", resourceType: "site" }],
                },
                {
                  connectionId: "github:repo-site-conn",
                  enabled: [{ provider: "static-site-host", resourceType: "site" }],
                },
              ],
            },
          ],
          defaults: {
            "static-site-host": { connectionId: "github:default-conn" },
          },
          bindings: [
            {
              scopeKind: "repository",
              scopeId: "42",
              provider: "static-site-host",
              connectionId: "github:repo-provider-conn",
            },
            {
              scopeKind: "repository",
              scopeId: "42",
              provider: "static-site-host",
              resource: "site",
              connectionId: "github:repo-site-conn",
            },
          ],
        }),
      );
    const result = yield* issueDeployKey();
    expect(result).toEqual(
      expect.objectContaining({
        _tag: "Success",
        success: expect.objectContaining({
          connection: "github:repo-site-conn",
        }),
      }),
    );
    expect(Arr.get(callArgs(), 1)).toEqual(
      Option.some({
        path: CONNECTOR_ROUTES.issue,
        args: {
          connection: "github:repo-site-conn",
          grant: {
            resourceType: "site",
            instance: "jive-sh/docs",
            permission: "publish",
          },
        },
      }),
    );
  });

  test("fails when no active static-site-host connection exists or when multiple exist without a default or binding", function* () {
    answers[CONNECTOR_ROUTES.discover] = () => Response.json(discoveredCatalog({ connectors: [], defaults: {}, bindings: [] }));
    expect(yield* issueDeployKey()).toEqual(failsWith("jive-sh's server has no active static-site-host connection for publishing sites"));
    expect(callsOf(CONNECTOR_ROUTES.issue)).toEqual([]);

    answers[CONNECTOR_ROUTES.discover] = () =>
      Response.json(
        discoveredCatalog({
          connectors: [
            {
              providers: [
                {
                  provider: "static-site-host",
                  resourceTypes: [{ name: "site", module: "sites" }],
                },
              ],
              connections: [
                {
                  connectionId: "github:conn-1",
                  enabled: [{ provider: "static-site-host", resourceType: "site" }],
                },
                {
                  connectionId: "github:conn-2",
                  enabled: [{ provider: "static-site-host", resourceType: "site" }],
                },
              ],
            },
          ],
          defaults: {},
          bindings: [],
        }),
      );
    expect(yield* issueDeployKey()).toEqual(
      failsWith("jive-sh's server has multiple active static-site-host connections; configure a default or repository binding"),
    );
    expect(callsOf(CONNECTOR_ROUTES.issue)).toEqual([]);
  });

  test("accepts case-insensitive canonical repository returned by the connector and rejects a different repository", function* () {
    const matched = yield* issueDeployKey("Jive-Sh/Docs");
    expect(matched).toEqual(
      expect.objectContaining({
        _tag: "Success",
        success: expect.objectContaining({ repository: "jive-sh/docs" }),
      }),
    );

    answers[CONNECTOR_ROUTES.issue] = () =>
      Response.json({
        status: "issued",
        variables: {
          GITHUB_PAGES_DEPLOY_KEY: DEPLOY_KEY,
          GITHUB_PAGES_REPOSITORY: "jive-sh/other",
          GITHUB_PAGES_BRANCH: "gh-pages",
        },
        expiresAt: EXPIRES_AT,
      });
    expect(yield* issueDeployKey("jive-sh/docs")).toEqual(failsWith('jive-sh\'s server issued a deploy key for "jive-sh/other", not "jive-sh/docs"'));
  });

  test("rejects unsafe repository or branch returned by /ci/connectors/issue without leaking the private key", function* () {
    for (const variables of [
      {
        GITHUB_PAGES_DEPLOY_KEY: DEPLOY_KEY,
        GITHUB_PAGES_REPOSITORY: "-evil/docs",
        GITHUB_PAGES_BRANCH: "gh-pages",
      },
      {
        GITHUB_PAGES_DEPLOY_KEY: DEPLOY_KEY,
        GITHUB_PAGES_REPOSITORY: "jive-sh/docs",
        GITHUB_PAGES_BRANCH: "main",
      },
      {
        GITHUB_PAGES_DEPLOY_KEY: DEPLOY_KEY,
        GITHUB_PAGES_REPOSITORY: "jive-sh/docs",
        GITHUB_PAGES_BRANCH: "--delete",
      },
    ]) {
      answers[CONNECTOR_ROUTES.issue] = () => Response.json({ status: "issued", variables, expiresAt: EXPIRES_AT });
      const result = yield* issueDeployKey();
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure).not.toContain("TEST_KEY_BODY");
        expect(result.failure).not.toContain("BEGIN OPENSSH PRIVATE KEY");
      }
    }
  });

  test("the request token only ever goes to GitHub's ID token endpoint", function* () {
    yield* issueDeployKey();
    yield* publication();
    const leaked = recorded.filter(
      ({ path, maybeAuthorization, body }) =>
        path !== "/id-token" &&
        (Option.exists(maybeAuthorization, (authorization) => authorization.includes("request-token")) ||
          new TextDecoder().decode(body).includes("request-token")),
    );
    expect(leaked).toEqual([]);
  });

  test("fails with the server's reason when discover or issue is refused", function* () {
    answers[CONNECTOR_ROUTES.discover] = () =>
      Response.json({
        status: "refused",
        reason: "a pull_request run may not publish",
      });
    expect(yield* issueDeployKey()).toEqual(failsWith("jive-sh's server refused discovering the site connection: a pull_request run may not publish"));
    expect(callsOf(CONNECTOR_ROUTES.issue)).toEqual([]);

    answers[CONNECTOR_ROUTES.discover] = () => Response.json(discoveredCatalog());
    answers[CONNECTOR_ROUTES.issue] = () =>
      Response.json({
        status: "refused",
        reason: 'repository:42 has no grant of "publish" on the site "jive-sh/docs"',
      });
    expect(yield* issueDeployKey()).toEqual(
      failsWith('jive-sh\'s server refused issuing a GitHub Pages deploy key: repository:42 has no grant of "publish" on the site "jive-sh/docs"'),
    );
  });

  test("fails on malformed /ci/connectors/issue response without echoing the private key", function* () {
    answers[CONNECTOR_ROUTES.issue] = () =>
      Response.json({
        status: "issued",
        variables: { GITHUB_PAGES_DEPLOY_KEY: DEPLOY_KEY },
      });
    const result = yield* issueDeployKey();
    expect(result).toEqual(failsWith(`${CONNECTOR_ROUTES.issue} on ${actionsOrigin} answered in a shape this abstract doesn't read`));
    if (result._tag === "Failure") expect(result.failure).not.toContain("TEST_KEY_BODY");
  });

  test("reports CI gate HTTP rejections and stops on redirects", function* () {
    answers[CONNECTOR_ROUTES.discover] = () => Response.json({ status: "refused", reason: "the job failed the CI gate" }, { status: 403 });
    expect(yield* issueDeployKey()).toEqual(failsWith(`${CONNECTOR_ROUTES.discover} on ${actionsOrigin} answered HTTP 403: the job failed the CI gate`));
    expect(callsOf(CONNECTOR_ROUTES.issue)).toEqual([]);

    answers[CONNECTOR_ROUTES.discover] = () => Response.redirect(`${base}/redirect-target`, 307);
    expect(yield* issueDeployKey()).toEqual(failsWith(`${CONNECTOR_ROUTES.discover} on ${actionsOrigin} answered HTTP 307`));
    expect(callsOf("/redirect-target")).toEqual([]);
  });
});

describe("the address of the organization's server", () => {
  const refused = [
    "http://jive-sh-org.convex.cloud",
    "https://jive-sh-org.convex.cloud.example.com",
    "https://example.com",
    "https://someone@jive-sh-org.convex.cloud",
    "https://jive-sh-org.convex.cloud:8443",
    "not a url",
  ];
  for (const url of refused) {
    test(`no ID token is asked for and nothing is sent when Jive recorded ${url}`, function* () {
      const result = yield* run((sites) =>
        sites.issueDeployKey({
          server: { ...organizationServer, url },
          idTokenRequest,
          repository: "jive-sh/docs",
        }),
      );
      expect(result).toEqual(failsWith("Cannot find the HTTP Actions address for jive-sh's server from its recorded URL"));
      expect(recorded).toEqual([]);
    });
  }
});

describe("publication", () => {
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly answer: object;
  }> = [
    { name: "building", answer: { status: "building" } },
    { name: "served", answer: { status: "served" } },
    {
      name: "failed",
      answer: { status: "failed", reason: "Page build failed." },
    },
  ];
  for (const { name, answer } of cases) {
    test(`answers ${name} via /ci/connectors/call sites.publication`, function* () {
      answers[CONNECTOR_ROUTES.call] = () => Response.json(answer);
      const result = yield* publication();
      expect(result).toEqual(expect.objectContaining({ _tag: "Success", success: answer }));
      expect(callArgs()).toEqual([
        {
          path: CONNECTOR_ROUTES.call,
          args: {
            connection: "github:conn-1",
            module: "sites",
            function: "publication",
            args: { id: "jive-sh/docs", revision: REVISION },
          },
        },
      ]);
      expect(ciCalls().map((call) => call.maybeAuthorization)).toEqual([Option.some("Bearer id-token-for jive-organization:jive-sh")]);
    });
  }

  test("fails cleanly when the site is missing or refused", function* () {
    answers[CONNECTOR_ROUTES.call] = () => Response.json({ status: "missing" });
    expect(yield* publication()).toEqual(failsWith("jive-sh's server reports no GitHub Pages site for jive-sh/docs"));

    answers[CONNECTOR_ROUTES.call] = () => Response.json({ status: "refused", reason: "only a deploy job may ask" });
    expect(yield* publication()).toEqual(failsWith(`jive-sh's server refused whether GitHub Pages serves ${REVISION}: only a deploy job may ask`));
  });
});
