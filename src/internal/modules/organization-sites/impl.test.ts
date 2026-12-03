import { afterAll, beforeEach, describe, expect, test as buntest } from "bun:test";
import { Effect, Layer, Redacted, pipe } from "effect";
import { FetchHttpClient } from "effect/http";
import { effunct, type EffectGen } from "effective-modules";
import { GithubActionsIdTokenImpl } from "../github-actions-id-token/impl";
import type { IdTokenRequest } from "../github-actions-id-token/interface";
import { AppGithubPagesModules, appGithubPagesModules } from "../index";
import type { OrganizationServer } from "../organization-directory/interface";
import { OrganizationSitesImpl, PIPELINE_SITES } from "./impl";
import type { IOrganizationSites } from "./interface";

/**
 * A loopback server stands in for GitHub's ID token endpoint and the organization's HTTP Actions host. It records
 * the requests to the CI routes and the archive upload so the tests can check where each token goes.
 */

function test(name: string, body: () => EffectGen<void, any, never>) {
  buntest(name, async () => { await Effect.runPromise(effunct(body)()); });
}

interface Recorded {
  readonly path: string;
  readonly method: string;
  readonly authorization: string | null;
  readonly contentType: string | null;
  readonly body: Uint8Array;
}

let answers: Record<string, unknown> = {};
let routeStatuses: Record<string, number> = {};
let idTokenStatus = 200;
let recorded: Array<Recorded> = [];

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const url = new URL(request.url);
    const body = new Uint8Array(await request.arrayBuffer());
    recorded.push({ path: url.pathname, method: request.method, authorization: request.headers.get("authorization"), contentType: request.headers.get("content-type"), body });
    if (url.pathname === "/id-token") {
      if (request.headers.get("authorization") !== "Bearer request-token") return new Response("bad request token", { status: 401 });
      return Response.json({ value: `id-token-for ${url.searchParams.get("audience")}` }, { status: idTokenStatus });
    }
    if (routeStatuses[url.pathname] === 307) return new Response(null, { status: 307, headers: { location: "/redirect-target" } });
    if (url.pathname === "/upload" && url.searchParams.get("ticket") === "fake-one-time-grant") return Response.json({ storageId: "kg2storage" });
    if (Object.hasOwn(answers, url.pathname)) return Response.json(answers[url.pathname], { status: routeStatuses[url.pathname] ?? 200 });
    return new Response("not found", { status: 404 });
  },
});
afterAll(() => server.stop(true));

const base = `http://127.0.0.1:${server.port}`;
const actionsOrigin = "https://jive-sh-org.convex.site";
const idTokenRequest: IdTokenRequest = { url: `${base}/id-token?api-version=2.0`, token: Redacted.make("request-token") };
const organizationServer: OrganizationServer = { organization: "jive-sh", url: "https://jive-sh-org.convex.cloud" };
const ARCHIVE = new Uint8Array([31, 139, 8, 0, 1, 2, 3]);
const REVISION = "c0ffee0000000000000000000000000000000000";

beforeEach(() => {
  recorded = [];
  idTokenStatus = 200;
  routeStatuses = {};
  answers = {
    [PIPELINE_SITES.archiveUploadUrl]: { status: "ready", uploadUrl: `${actionsOrigin}/upload?ticket=fake-one-time-grant` },
    [PIPELINE_SITES.publish]: { status: "published", revision: REVISION },
    [PIPELINE_SITES.publication]: { status: "served" },
  };
});

const layer = pipe(
  OrganizationSitesImpl.Layer,
  Layer.provideMerge(GithubActionsIdTokenImpl.Layer),
  Layer.provideMerge(FetchHttpClient.layer),
);

const loopbackFetch = Object.assign((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
  const url = new URL(String(input));
  if (url.origin === actionsOrigin) return fetch(new URL(url.pathname + url.search, base), init);
  if (url.origin === base) return fetch(url, init);
  throw new Error(`Unexpected request origin ${url.origin}`);
}, { preconnect: fetch.preconnect });

const run = <A>(body: (sites: IOrganizationSites) => EffectGen<A, string>) =>
  pipe(
    Effect.result(effunct(function* (): EffectGen<A, string, AppGithubPagesModules.OrganizationSites> {
      return yield* body(yield* appGithubPagesModules.OrganizationSites);
    })()),
    Effect.provide(layer),
    Effect.provideService(FetchHttpClient.Fetch, loopbackFetch),
  );

const publish = () => run((sites) => sites.publish({ server: organizationServer, idTokenRequest, archive: ARCHIVE, message: "Deploy jive-sh/docs@1a2b to Production" }));
const publication = () => run((sites) => sites.publication({ server: { ...organizationServer, url: actionsOrigin }, idTokenRequest, revision: REVISION }));
const callsOf = (path: string) => recorded.filter((request) => request.path === path);
const ciCalls = () => recorded.filter(({ path }) => path.startsWith("/ci/pages/"));
const callArgs = () => ciCalls().map(({ path, body }) => ({ path, args: JSON.parse(new TextDecoder().decode(body)) }));

describe("publish", () => {
  test("uploads the archive, then has the server publish it, each call with an ID token for this organization's server", function* () {
    const result = yield* publish();
    expect(result).toEqual(expect.objectContaining({ _tag: "Success", success: REVISION }));
    expect(recorded.map(({ path }) => path)).toEqual(["/id-token", "/ci/pages/archive-upload-url", "/upload", "/id-token", "/ci/pages/publish"]);
    expect(callsOf("/id-token").map(({ authorization }) => authorization)).toEqual(["Bearer request-token", "Bearer request-token"]);
    expect(callArgs()).toEqual([
      expect.objectContaining({ path: PIPELINE_SITES.archiveUploadUrl, args: {} }),
      expect.objectContaining({ path: PIPELINE_SITES.publish, args: { archive: "kg2storage", message: "Deploy jive-sh/docs@1a2b to Production" } }),
    ]);
    for (const call of ciCalls()) {
      expect(call.method).toBe("POST");
      expect(call.contentType).toContain("application/json");
      expect(call.authorization).toBe("Bearer id-token-for jive-organization:jive-sh");
    }
  });

  test("uploads exactly the archive's bytes as gzip, with no token of any kind", function* () {
    yield* publish();
    const [upload] = callsOf("/upload");
    expect(upload!.method).toBe("POST");
    expect(upload!.contentType).toBe("application/gzip");
    expect(upload!.authorization).toBeNull();
    expect([...upload!.body]).toEqual([...ARCHIVE]);
  });

  test("the request token only ever goes to GitHub's ID token endpoint", function* () {
    yield* publish();
    yield* publication();
    const leaked = recorded.filter(({ path, authorization, body }) => path !== "/id-token" && ((authorization ?? "").includes("request-token") || new TextDecoder().decode(body).includes("request-token")));
    expect(leaked).toEqual([]);
  });

  test("uploads nothing when the server refuses an upload address", function* () {
    answers[PIPELINE_SITES.archiveUploadUrl] = { status: "refused", reason: "a pull_request run may not publish" };
    const result = yield* publish();
    expect(result).toEqual(expect.objectContaining({ _tag: "Failure", failure: "jive-sh's server refused a place to upload the site: a pull_request run may not publish" }));
    expect(callsOf("/upload")).toEqual([]);
    expect(callsOf(PIPELINE_SITES.publish)).toEqual([]);
  });

  test("fails with the server's reason when it refuses the publish", function* () {
    answers[PIPELINE_SITES.publish] = { status: "refused", reason: "jive-sh/docs has no GitHub Pages site" };
    const result = yield* publish();
    expect(result).toEqual(expect.objectContaining({ _tag: "Failure", failure: "jive-sh's server refused publishing the site: jive-sh/docs has no GitHub Pages site" }));
  });

  test("names the route when the server has no such route", function* () {
    delete answers[PIPELINE_SITES.archiveUploadUrl];
    const result = yield* publish();
    expect(result._tag).toBe("Failure");
    expect(result._tag === "Failure" ? result.failure : "").toBe(`${PIPELINE_SITES.archiveUploadUrl} on ${actionsOrigin} answered HTTP 404`);
  });

  test("fails on an answer outside the contract instead of guessing", function* () {
    answers[PIPELINE_SITES.publish] = { status: "published" };
    const result = yield* publish();
    expect(result._tag === "Failure" ? result.failure : "").toBe(`${PIPELINE_SITES.publish} on ${actionsOrigin} answered in a shape this abstract doesn't read`);
  });

  test("asks the server nothing when GitHub refuses the ID token", function* () {
    idTokenStatus = 403;
    const result = yield* publish();
    expect(result).toEqual(expect.objectContaining({ _tag: "Failure", failure: "GitHub refused the job's ID token for jive-organization:jive-sh with HTTP 403" }));
    expect(recorded.map(({ path }) => path)).toEqual(["/id-token"]);
  });

  test("reports a CI gate rejection before any upload", function* () {
    routeStatuses[PIPELINE_SITES.archiveUploadUrl] = 403;
    answers[PIPELINE_SITES.archiveUploadUrl] = { status: "refused", reason: "the job failed the CI gate" };
    const result = yield* publish();
    expect(result._tag === "Failure" ? result.failure : "").toBe(`${PIPELINE_SITES.archiveUploadUrl} on ${actionsOrigin} answered HTTP 403: the job failed the CI gate`);
    expect(callsOf("/upload")).toEqual([]);
  });

  for (const path of [PIPELINE_SITES.archiveUploadUrl, "/upload"]) {
    test(`stops at a redirect from ${path}`, function* () {
      routeStatuses[path] = 307;
      const result = yield* publish();
      expect(result._tag === "Failure" ? result.failure : "").toContain("answered HTTP 307");
      expect(callsOf("/redirect-target")).toEqual([]);
      expect(callsOf(PIPELINE_SITES.publish)).toEqual([]);
    });
  }
});

describe("publication", () => {
  const cases: ReadonlyArray<{ readonly name: string; readonly answer: unknown }> = [
    { name: "building", answer: { status: "building" } },
    { name: "served", answer: { status: "served" } },
    { name: "failed", answer: { status: "failed", reason: "Page build failed." } },
  ];
  for (const { name, answer } of cases) {
    test(`answers ${name} as the server does`, function* () {
      answers[PIPELINE_SITES.publication] = answer;
      const result = yield* publication();
      expect(result).toEqual(expect.objectContaining({ _tag: "Success", success: answer }));
      expect(callArgs()).toEqual([{ path: "/ci/pages/publication", args: { revision: REVISION } }]);
      expect(ciCalls()[0]?.authorization).toBe("Bearer id-token-for jive-organization:jive-sh");
    });
  }

  test("fails with the server's reason when it refuses", function* () {
    answers[PIPELINE_SITES.publication] = { status: "refused", reason: "only a deploy job may ask" };
    const result = yield* publication();
    expect(result).toEqual(expect.objectContaining({ _tag: "Failure", failure: `jive-sh's server refused whether GitHub Pages serves ${REVISION}: only a deploy job may ask` }));
  });
});
