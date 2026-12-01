import { describe, expect, test as buntest } from "bun:test";
import { convexSiteUrl, convexUrl } from "@jive-sh/server-client";
import { Effect, Layer, Option, Redacted, pipe } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { effunct, type EffectGen } from "effective-modules";
import { OSPlatform, type IOSPlatform } from "jive-abstract-library";
import { AppGithubPagesModules, appGithubPagesModules } from "../index";
import { JiveSitesImpl } from "./impl";

/**
 * JiveSitesImpl against a fake HTTP client: the request each call sends, how each answer is read, and that no token
 * ever comes out in a failure, which a public repository's job log would show. No request leaves the process.
 */

function test(name: string, body: () => EffectGen<void, any, never>) {
  buntest(name, async () => { await Effect.runPromise(effunct(body)()); });
}

const ID_TOKEN = "eyJ-the-id-token";
const REQUEST_TOKEN = "the-request-token";
const SESSION_TOKEN = "jive_the-session-token";
const REVISION = "c0ffee0000000000000000000000000000000000";
const SECRETS = [ID_TOKEN, REQUEST_TOKEN, SESSION_TOKEN];
const ENVIRONMENT = { ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.example/request?api-version=2", ACTIONS_ID_TOKEN_REQUEST_TOKEN: REQUEST_TOKEN };
const session = { sessionToken: Redacted.make(SESSION_TOKEN) };

type Answer = { readonly status?: number; readonly body: string };
interface Sent { readonly method: string; readonly url: string; readonly authorization: string | undefined; readonly body: unknown }

const json = (value: unknown, status = 200): Answer => ({ status, body: JSON.stringify(value) });
const success = (value: unknown): Answer => json({ status: "success", value });

/** Runs a program against answers given in order. */
function withAnswers<A>(
  input: { readonly answers: ReadonlyArray<Answer>; readonly environment?: Readonly<Record<string, string>> },
  program: () => EffectGen<A, any, AppGithubPagesModules.JiveSites>,
) {
  const sent: Array<Sent> = [];
  const client = HttpClient.make((request, url) => Effect.sync(() => {
    const body = request.body._tag === "Uint8Array" ? request.body.body : null;
    sent.push({ method: request.method, url: url.href, authorization: request.headers["authorization"], body });
    const answer = input.answers[sent.length - 1] ?? json({ status: "error", errorMessage: "no answer left" }, 500);
    return HttpClientResponse.fromWeb(request, new Response(answer.body, { status: answer.status ?? 200 }));
  }));
  const environment: Readonly<Record<string, string>> = input.environment ?? ENVIRONMENT;
  const platform = { *readEnv(name: string): EffectGen<Option.Option<string>> { return Option.fromUndefinedOr(environment[name]); } } as IOSPlatform;
  return pipe(
    Effect.result(effunct(program)()),
    Effect.map((result) => ({ result, sent })),
    Effect.provide(pipe(JiveSitesImpl.Layer, Layer.provide(Layer.mergeAll(Layer.succeed(HttpClient.HttpClient, client), Layer.succeed(OSPlatform, platform))))),
  );
}
const bodyOf = (sent: Sent) => JSON.parse(new TextDecoder().decode(sent.body as Uint8Array));

describe("signIn", () => {
  test("exchanges the job's ID token, for Jive's audience, for a session", function* () {
    const { result, sent } = yield* withAnswers({ answers: [json({ value: ID_TOKEN }), success({ status: "signedIn", sessionToken: SESSION_TOKEN, expiresAt: 1 })] }, function* () {
      return yield* (yield* appGithubPagesModules.JiveSites).signIn();
    });
    expect(sent.map(({ method, url, authorization }) => ({ method, url, authorization }))).toEqual([
      { method: "GET", url: "https://token.actions.example/request?api-version=2&audience=https%3A%2F%2Fapi.jive.sh", authorization: `Bearer ${REQUEST_TOKEN}` },
      { method: "POST", url: `${convexUrl}/api/action`, authorization: `Bearer ${ID_TOKEN}` },
    ]);
    expect(bodyOf(sent[1]!)).toEqual({ path: "pipelineSessions:signIn", args: {}, format: "json" });
    expect(result._tag === "Success" ? Redacted.value(result.success.sessionToken) : "").toBe(SESSION_TOKEN);
    // A log of the session shows no token.
    expect(result._tag === "Success" ? `${JSON.stringify(result.success)} ${String(result.success.sessionToken)}` : "").not.toContain(SESSION_TOKEN);
  });

  for (const missing of Object.keys(ENVIRONMENT)) {
    test(`sends nothing without ${missing}`, function* () {
      const environment = Object.fromEntries(Object.entries(ENVIRONMENT).filter(([name]) => name !== missing));
      const { result, sent } = yield* withAnswers({ answers: [], environment }, function* () { return yield* (yield* appGithubPagesModules.JiveSites).signIn(); });
      expect(result._tag === "Failure" ? result.failure : "").toContain("id-token: write");
      expect(sent).toEqual([]);
    });
  }
});

describe("upload", () => {
  test("sends the archive's bytes with the session as the bearer", function* () {
    const archive = new Uint8Array([31, 139, 8, 0, 255]);
    const { result, sent } = yield* withAnswers({ answers: [json({ status: "uploaded", archiveId: "archive-1" })] }, function* () {
      return yield* (yield* appGithubPagesModules.JiveSites).upload({ session, archive });
    });
    expect(result._tag === "Success" ? result.success : "").toBe("archive-1");
    expect(sent).toEqual([{ method: "POST", url: `${convexSiteUrl}/site-archives`, authorization: `Bearer ${SESSION_TOKEN}`, body: archive }]);
  });
});

describe("publish and publication", () => {
  test("publish names the archive and the message, and no site", function* () {
    const { result, sent } = yield* withAnswers({ answers: [success({ status: "published", revision: REVISION })] }, function* () {
      return yield* (yield* appGithubPagesModules.JiveSites).publish({ session, archiveId: "archive-1", message: "Deploy" });
    });
    expect(result._tag === "Success" ? result.success : "").toBe(REVISION);
    expect(bodyOf(sent[0]!)).toEqual({ path: "sites:publish", args: { sessionToken: SESSION_TOKEN, archiveId: "archive-1", message: "Deploy" }, format: "json" });
    expect(sent[0]!.authorization).toBeUndefined();
  });

  for (const answer of [{ status: "building" }, { status: "served" }, { status: "failed", reason: "Page build failed." }] as const) {
    test(`publication gives ${answer.status} as it is`, function* () {
      const { result } = yield* withAnswers({ answers: [success(answer)] }, function* () {
        return yield* (yield* appGithubPagesModules.JiveSites).publication({ session, revision: REVISION });
      });
      expect(result._tag === "Success" ? result.success : null).toEqual(answer);
    });
  }
});

/** Every call, as the one program a bad answer is given to. */
const CALLS = [
  { name: "signIn", before: [json({ value: ID_TOKEN })], run: function* () { return yield* (yield* appGithubPagesModules.JiveSites).signIn(); } },
  { name: "upload", before: [], run: function* () { return yield* (yield* appGithubPagesModules.JiveSites).upload({ session, archive: new Uint8Array([1]) }); } },
  { name: "publish", before: [], run: function* () { return yield* (yield* appGithubPagesModules.JiveSites).publish({ session, archiveId: "archive-1", message: "Deploy" }); } },
  { name: "publication", before: [], run: function* () { return yield* (yield* appGithubPagesModules.JiveSites).publication({ session, revision: REVISION }); } },
] as const;

describe("a failure", () => {
  for (const call of CALLS) {
    test(`of ${call.name} carries Jive's reason when it refuses`, function* () {
      const refusal = { status: "refused", reason: "only a job on the default branch may" };
      const { result } = yield* withAnswers({ answers: [...call.before, call.name === "upload" ? json(refusal, 403) : success(refusal)] }, call.run as () => EffectGen<unknown, any, AppGithubPagesModules.JiveSites>);
      expect(result._tag === "Failure" ? result.failure : "").toContain("only a job on the default branch may");
    });

    for (const { name, answer } of [
      { name: "isn't JSON", answer: { body: `<html>${SECRETS.join(" ")}</html>`, status: 502 } },
      { name: "has another shape", answer: json({ surprising: SECRETS }) },
      { name: "is a Convex answer of another shape", answer: success({ status: "signedOut", sessionToken: SESSION_TOKEN, idToken: ID_TOKEN, requestToken: REQUEST_TOKEN }) },
      { name: "has a token where something else goes", answer: success({ status: SESSION_TOKEN, revision: ID_TOKEN, archiveId: [REQUEST_TOKEN] }) },
    ]) {
      test(`of ${call.name} shows no token when the answer ${name}`, function* () {
        const { result } = yield* withAnswers({ answers: [...call.before, answer] }, call.run as () => EffectGen<unknown, any, AppGithubPagesModules.JiveSites>);
        expect(result._tag).toBe("Failure");
        const shown = result._tag === "Failure" ? String(result.failure) : "";
        expect(shown).not.toBe("");
        for (const secret of SECRETS) expect(shown).not.toContain(secret);
      });
    }
  }

  test("omits decoder details from a malformed Convex success response", function* () {
    const { result } = yield* withAnswers({ answers: [success({ status: SESSION_TOKEN })] }, function* () {
      return yield* (yield* appGithubPagesModules.JiveSites).publish({ session, archiveId: "archive-1", message: "Deploy" });
    });
    expect(result._tag === "Failure" ? result.failure : "").toBe("sites:publish answered in an unexpected shape");
  });

  test("of GitHub's ID token service shows no token", function* () {
    const { result, sent } = yield* withAnswers({ answers: [json({ token: ID_TOKEN })] }, function* () { return yield* (yield* appGithubPagesModules.JiveSites).signIn(); });
    expect(result._tag).toBe("Failure");
    const shown = result._tag === "Failure" ? String(result.failure) : "";
    expect(shown).not.toBe("");
    for (const secret of SECRETS) expect(shown).not.toContain(secret);
    expect(sent).toHaveLength(1);
  });
});
