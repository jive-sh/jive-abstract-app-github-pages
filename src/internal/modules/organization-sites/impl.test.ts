import { afterAll, beforeEach, describe, expect, test as buntest } from "bun:test";
import { Effect, Layer, Option, Record, Redacted, Schema, pipe } from "effect";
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

/** What GitHub answers a request that carries the job's request token, by the audience it names. */
type IdTokenAnswer = (audience: string) => Response;
const issuesIdToken: IdTokenAnswer = (audience) => Response.json({ value: `id-token-for ${audience}` });

const UPLOAD = "/upload?ticket=fake-one-time-grant";

/** What each other address answers, by its path and query; an address with no answer is a 404. */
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
const idTokenRequest: IdTokenRequest = { url: `${base}/id-token?api-version=2.0`, token: Redacted.make("request-token") };
const organizationServer: OrganizationServer = { organization: "jive-sh", url: "https://jive-sh-org.convex.cloud" };
const ARCHIVE = new Uint8Array([31, 139, 8, 0, 1, 2, 3]);
const REVISION = "c0ffee0000000000000000000000000000000000";

beforeEach(() => {
  recorded = [];
  idTokenAnswer = issuesIdToken;
  answers = {
    [PIPELINE_SITES.archiveUploadUrl]: () => Response.json({ status: "ready", uploadUrl: `${actionsOrigin}${UPLOAD}` }),
    [UPLOAD]: () => Response.json({ storageId: "kg2storage" }),
    [PIPELINE_SITES.publish]: () => Response.json({ status: "published", revision: REVISION }),
    [PIPELINE_SITES.publication]: () => Response.json({ status: "served" }),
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

const publish = () =>
  run((sites) => sites.publish({ server: organizationServer, idTokenRequest, archive: ARCHIVE, message: "Deploy jive-sh/docs@1a2b to Production" }));
const publication = () => run((sites) => sites.publication({ server: { ...organizationServer, url: actionsOrigin }, idTokenRequest, revision: REVISION }));
const callsOf = (path: string) => recorded.filter((request) => request.path === path);
const ciCalls = () => recorded.filter(({ path }) => path.startsWith("/ci/pages/"));
const decodeArgs = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)));
const callArgs = () => ciCalls().map(({ path, body }) => ({ path, args: decodeArgs(new TextDecoder().decode(body)) }));
const failsWith = (failure: string) => expect.objectContaining({ _tag: "Failure", failure });

describe("publish", () => {
  test("uploads the archive, then has the server publish it, each call with an ID token for this organization's server", function* () {
    const result = yield* publish();
    expect(result).toEqual(expect.objectContaining({ _tag: "Success", success: REVISION }));
    expect(recorded.map(({ path }) => path)).toEqual(["/id-token", "/ci/pages/archive-upload-url", "/upload", "/id-token", "/ci/pages/publish"]);
    expect(callsOf("/id-token").map((call) => call.maybeAuthorization)).toEqual([Option.some("Bearer request-token"), Option.some("Bearer request-token")]);
    expect(callArgs()).toEqual([
      expect.objectContaining({ path: PIPELINE_SITES.archiveUploadUrl, args: {} }),
      expect.objectContaining({ path: PIPELINE_SITES.publish, args: { archive: "kg2storage", message: "Deploy jive-sh/docs@1a2b to Production" } }),
    ]);
    for (const call of ciCalls()) {
      expect(call.method).toBe("POST");
      expect(call.maybeContentType).toEqual(Option.some("application/json"));
      expect(call.maybeAuthorization).toEqual(Option.some("Bearer id-token-for jive-organization:jive-sh"));
    }
  });

  test("uploads exactly the archive's bytes as gzip, with no token of any kind", function* () {
    yield* publish();
    expect(callsOf("/upload")).toEqual([
      {
        path: "/upload",
        method: "POST",
        maybeAuthorization: Option.none(),
        maybeContentType: Option.some("application/gzip"),
        body: ARCHIVE,
      },
    ]);
  });

  test("the request token only ever goes to GitHub's ID token endpoint", function* () {
    yield* publish();
    yield* publication();
    const leaked = recorded.filter(
      ({ path, maybeAuthorization, body }) =>
        path !== "/id-token" &&
        (Option.exists(maybeAuthorization, (authorization) => authorization.includes("request-token")) ||
          new TextDecoder().decode(body).includes("request-token")),
    );
    expect(leaked).toEqual([]);
  });

  test("uploads nothing when the server refuses an upload address", function* () {
    answers[PIPELINE_SITES.archiveUploadUrl] = () => Response.json({ status: "refused", reason: "a pull_request run may not publish" });
    const result = yield* publish();
    expect(result).toEqual(failsWith("jive-sh's server refused a place to upload the site: a pull_request run may not publish"));
    expect(callsOf("/upload")).toEqual([]);
    expect(callsOf(PIPELINE_SITES.publish)).toEqual([]);
  });

  test("fails with the server's reason when it refuses the publish", function* () {
    answers[PIPELINE_SITES.publish] = () => Response.json({ status: "refused", reason: "jive-sh/docs has no GitHub Pages site" });
    const result = yield* publish();
    expect(result).toEqual(failsWith("jive-sh's server refused publishing the site: jive-sh/docs has no GitHub Pages site"));
  });

  test("names the route when the server has no such route", function* () {
    delete answers[PIPELINE_SITES.archiveUploadUrl];
    const result = yield* publish();
    expect(result).toEqual(failsWith(`${PIPELINE_SITES.archiveUploadUrl} on ${actionsOrigin} answered HTTP 404`));
  });

  test("fails on an answer outside the contract instead of guessing", function* () {
    answers[PIPELINE_SITES.publish] = () => Response.json({ status: "published" });
    const result = yield* publish();
    expect(result).toEqual(failsWith(`${PIPELINE_SITES.publish} on ${actionsOrigin} answered in a shape this abstract doesn't read`));
  });

  test("fails on an answer that is not JSON", function* () {
    answers[PIPELINE_SITES.publish] = () => new Response("<h1>published</h1>");
    const result = yield* publish();
    expect(result).toEqual(failsWith(`${PIPELINE_SITES.publish} on ${actionsOrigin} answered a body that is not JSON`));
  });

  const uploadAnswers: ReadonlyArray<{ readonly name: string; readonly answer: () => Response; readonly problem: string }> = [
    { name: "is refused", answer: () => new Response("expired", { status: 410 }), problem: "HTTP 410" },
    { name: "answers a body that is not JSON", answer: () => new Response("stored"), problem: "a body that is not JSON" },
    { name: "answers no storage id", answer: () => Response.json({ stored: true }), problem: "no storage id" },
    { name: "answers an empty body", answer: () => new Response(""), problem: "no storage id" },
  ];
  for (const { name, answer, problem } of uploadAnswers) {
    test(`publishes nothing when the upload ${name}`, function* () {
      answers[UPLOAD] = answer;
      const result = yield* publish();
      expect(result).toEqual(failsWith(`Uploading the site's archive (7 bytes) to jive-sh's server answered ${problem}`));
      expect(callsOf(PIPELINE_SITES.publish)).toEqual([]);
    });
  }

  const idTokenAnswers: ReadonlyArray<{ readonly name: string; readonly answer: IdTokenAnswer; readonly problem: string }> = [
    {
      name: "refuses the ID token",
      answer: () => new Response("forbidden", { status: 403 }),
      problem: "GitHub refused the job's ID token for jive-organization:jive-sh with HTTP 403",
    },
    {
      name: "answers a body that is not JSON",
      answer: () => new Response("token"),
      problem: "GitHub answered the ID token request for jive-organization:jive-sh with a body that is not JSON",
    },
    {
      name: "answers no token",
      answer: () => Response.json({ count: 1 }),
      problem: 'GitHub\'s ID token answer for jive-organization:jive-sh is not {"value": <token>}: ',
    },
    {
      name: "answers an empty body",
      answer: () => new Response(""),
      problem: 'GitHub\'s ID token answer for jive-organization:jive-sh is not {"value": <token>}: ',
    },
  ];
  for (const { name, answer, problem } of idTokenAnswers) {
    test(`asks the server nothing when GitHub ${name}`, function* () {
      idTokenAnswer = answer;
      const result = yield* publish();
      expect(result).toEqual(expect.objectContaining({ _tag: "Failure", failure: expect.stringContaining(problem) }));
      expect(recorded.map(({ path }) => path)).toEqual(["/id-token"]);
    });
  }

  test("reports a CI gate rejection before any upload", function* () {
    answers[PIPELINE_SITES.archiveUploadUrl] = () => Response.json({ status: "refused", reason: "the job failed the CI gate" }, { status: 403 });
    const result = yield* publish();
    expect(result).toEqual(failsWith(`${PIPELINE_SITES.archiveUploadUrl} on ${actionsOrigin} answered HTTP 403: the job failed the CI gate`));
    expect(callsOf("/upload")).toEqual([]);
  });

  const unreadableRejections: ReadonlyArray<{ readonly name: string; readonly answer: () => Response; readonly problem: string }> = [
    { name: "that is not JSON", answer: () => new Response("<h1>Forbidden</h1>", { status: 403 }), problem: "HTTP 403 with a body that is not JSON" },
    {
      name: "outside the contract",
      answer: () => Response.json({ error: "Forbidden" }, { status: 403 }),
      problem: "HTTP 403 in a shape this abstract doesn't read",
    },
  ];
  for (const { name, answer, problem } of unreadableRejections) {
    test(`says a rejection's reason could not be read when it comes in a body ${name}`, function* () {
      answers[PIPELINE_SITES.archiveUploadUrl] = answer;
      const result = yield* publish();
      expect(result).toEqual(failsWith(`${PIPELINE_SITES.archiveUploadUrl} on ${actionsOrigin} answered ${problem}`));
      expect(callsOf("/upload")).toEqual([]);
    });
  }

  for (const address of [PIPELINE_SITES.archiveUploadUrl, UPLOAD]) {
    test(`stops at a redirect from ${address}`, function* () {
      answers[address] = () => Response.redirect(`${base}/redirect-target`, 307);
      const result = yield* publish();
      expect(result).toEqual(expect.objectContaining({ _tag: "Failure", failure: expect.stringContaining("answered HTTP 307") }));
      expect(callsOf("/redirect-target")).toEqual([]);
      expect(callsOf(PIPELINE_SITES.publish)).toEqual([]);
    });
  }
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
      const result = yield* run((sites) => sites.publish({ server: { ...organizationServer, url }, idTokenRequest, archive: ARCHIVE, message: "Deploy" }));
      expect(result).toEqual(failsWith("Cannot find the HTTP Actions address for jive-sh's server from its recorded URL"));
      expect(recorded).toEqual([]);
    });
  }
});

describe("publication", () => {
  const cases: ReadonlyArray<{ readonly name: string; readonly answer: object }> = [
    { name: "building", answer: { status: "building" } },
    { name: "served", answer: { status: "served" } },
    { name: "failed", answer: { status: "failed", reason: "Page build failed." } },
  ];
  for (const { name, answer } of cases) {
    test(`answers ${name} as the server does`, function* () {
      answers[PIPELINE_SITES.publication] = () => Response.json(answer);
      const result = yield* publication();
      expect(result).toEqual(expect.objectContaining({ _tag: "Success", success: answer }));
      expect(callArgs()).toEqual([{ path: "/ci/pages/publication", args: { revision: REVISION } }]);
      expect(ciCalls().map((call) => call.maybeAuthorization)).toEqual([Option.some("Bearer id-token-for jive-organization:jive-sh")]);
    });
  }

  test("fails with the server's reason when it refuses", function* () {
    answers[PIPELINE_SITES.publication] = () => Response.json({ status: "refused", reason: "only a deploy job may ask" });
    const result = yield* publication();
    expect(result).toEqual(failsWith(`jive-sh's server refused whether GitHub Pages serves ${REVISION}: only a deploy job may ask`));
  });
});
