import { afterAll, beforeEach, expect, test } from "bun:test";
import { Effect, Option, Redacted, Schema, pipe } from "effect";
import { effunct, type EffectGen } from "effective-modules";
import { type AppGithubPagesModules, appGithubPagesModules } from "../index";
import { ConvexFunctionsImpl } from "./impl";
import type { ConvexFunctionCall } from "./interface";

/** ConvexFunctionsImpl over real HTTP, against a loopback server that answers as a Convex deployment's HTTP API does. */

const RequestBody = Schema.fromJsonString(Schema.Struct({ path: Schema.String, args: Schema.Unknown }));

interface Recorded {
  readonly route: string;
  readonly maybeAuthorization: Option.Option<string>;
  readonly body: typeof RequestBody.Type;
}

const answers = (value: string | number) => () => Response.json({ status: "success", value, logLines: [] });

let answer = answers("https://jive-sh-org.convex.cloud");
let recorded: Array<Recorded> = [];

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    recorded.push({
      route: new URL(request.url).pathname,
      maybeAuthorization: Option.fromNullOr(request.headers.get("authorization")),
      body: Schema.decodeUnknownSync(RequestBody)(await request.text()),
    });
    return answer();
  },
});
afterAll(() => server.stop(true));
beforeEach(() => {
  recorded = [];
  answer = answers("https://jive-sh-org.convex.cloud");
});

const deploymentUrl = server.url.origin;
const FUNCTION = "organizationBuildPlan:authenticatedUrl";

const call = (kind: ConvexFunctionCall<typeof Schema.String>["kind"]) =>
  Effect.runPromise(
    pipe(
      Effect.result(
        effunct(function* (): EffectGen<string, string, AppGithubPagesModules.ConvexFunctions> {
          return yield* (yield* appGithubPagesModules.ConvexFunctions).call({
            deploymentUrl,
            kind,
            path: FUNCTION,
            args: { name: "jive-sh" },
            bearer: Redacted.make("the-id-token"),
            answer: Schema.NonEmptyString,
          });
        })(),
      ),
      Effect.provide(ConvexFunctionsImpl.Layer),
    ),
  );

const kinds: ReadonlyArray<{ readonly kind: ConvexFunctionCall<typeof Schema.String>["kind"] }> = [{ kind: "query" }, { kind: "mutation" }, { kind: "action" }];
test.each(kinds)("runs a $kind with the bearer token and returns its decoded answer", async ({ kind }) => {
  expect(await call(kind)).toEqual(expect.objectContaining({ _tag: "Success", success: "https://jive-sh-org.convex.cloud" }));
  expect(recorded).toEqual([
    { route: `/api/${kind}`, maybeAuthorization: Option.some("Bearer the-id-token"), body: { path: FUNCTION, args: [{ name: "jive-sh" }] } },
  ]);
});

test("fails with the deployment's own error message", async () => {
  answer = () => Response.json({ status: "error", errorMessage: "this job may not ask", logLines: [] });
  expect(await call("query")).toEqual(expect.objectContaining({ _tag: "Failure", failure: `${FUNCTION} on ${deploymentUrl} failed: this job may not ask` }));
});

test("fails on an answer the caller's schema refuses, saying what is wrong with it", async () => {
  answer = answers(7);
  const failure = expect.stringMatching(
    /^organizationBuildPlan:authenticatedUrl on http:\/\/127\.0\.0\.1:\d+ answered in a shape this abstract doesn't read:\nExpected string/,
  );
  expect(await call("query")).toEqual(expect.objectContaining({ _tag: "Failure", failure }));
});
