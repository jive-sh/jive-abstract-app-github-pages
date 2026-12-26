import { describe, expect, test as buntest } from "bun:test";
import { convexUrl } from "@jive-sh/server-client";
import { Effect, Layer, Redacted, Schema, pipe } from "effect";
import { effunct, type EffectGen } from "effective-modules";
import type { AnswerSchema } from "../../common/server-answer";
import { ConvexFunctionsImpl } from "../convex-functions/impl";
import type { ConvexFunctionCall } from "../convex-functions/interface";
import { GithubActionsIdTokenImpl } from "../github-actions-id-token/impl";
import type { IdTokenRequest } from "../github-actions-id-token/interface";
import { AppGithubPagesModules, appGithubPagesModules } from "../index";
import { MAIN_SERVER_AUDIENCE, OrganizationDirectoryImpl } from "./impl";
import type { OrganizationServer } from "./interface";

/**
 * OrganizationDirectoryImpl against fake ID tokens and a fake Convex client: which of Jive's functions it reads, with
 * a token for which audience, and what each answer means.
 */

function test(name: string, body: () => EffectGen<void, unknown, never>) {
  buntest(name, async () => {
    await Effect.runPromise(effunct(body)());
  });
}

const idTokenRequest: IdTokenRequest = { url: "https://token.example/request", token: Redacted.make("request-token") };

/** `answer` is the JSON Jive's function answers with, as it arrives. */
function serverOf(answer: string) {
  const calls: Array<{ readonly deploymentUrl: string; readonly kind: string; readonly path: string; readonly args: unknown; readonly bearer: string }> = [];
  const audiences: Array<string> = [];
  const layers = Layer.mergeAll(
    GithubActionsIdTokenImpl.mockLayer({
      *issue(input: { readonly request: IdTokenRequest; readonly audience: string }): EffectGen<Redacted.Redacted<string>, string> {
        yield* Effect.sync(() => {
          audiences.push(input.audience);
        });
        return Redacted.make(`id-token-for ${input.audience}`);
      },
    }),
    ConvexFunctionsImpl.mockLayer({
      *call<S extends AnswerSchema>(input: ConvexFunctionCall<S>): EffectGen<S["Type"], string> {
        calls.push({ deploymentUrl: input.deploymentUrl, kind: input.kind, path: input.path, args: input.args, bearer: Redacted.value(input.bearer) });
        return yield* pipe(
          Schema.decodeUnknownEffect(Schema.fromJsonString(input.answer))(answer),
          Effect.mapError(() => "outside the contract"),
        );
      },
    }),
  );
  return pipe(
    Effect.result(
      effunct(function* (): EffectGen<OrganizationServer, string, AppGithubPagesModules.OrganizationDirectory> {
        return yield* (yield* appGithubPagesModules.OrganizationDirectory).serverOf({ organization: "jive-sh", idTokenRequest });
      })(),
    ),
    Effect.provide(pipe(OrganizationDirectoryImpl.Layer, Layer.provide(layers))),
    Effect.map((result) => ({ result, calls, audiences })),
  );
}

describe("serverOf", () => {
  test("reads the organization's recorded server from Jive's main server, with an ID token for Jive's audience", function* () {
    const { result, calls, audiences } = yield* serverOf('"https://jive-sh-org.convex.cloud"');
    expect(result).toEqual(expect.objectContaining({ _tag: "Success", success: { organization: "jive-sh", url: "https://jive-sh-org.convex.cloud" } }));
    expect(audiences).toEqual([MAIN_SERVER_AUDIENCE]);
    expect(calls).toEqual([
      {
        deploymentUrl: convexUrl,
        kind: "query",
        path: "organizationBuildPlan:authenticatedUrl",
        args: { name: "jive-sh" },
        bearer: "id-token-for https://api.jive.sh",
      },
    ]);
  });

  test("fails, saying which jobs Jive answers, when it answers no server", function* () {
    const { result } = yield* serverOf("null");
    expect(result).toEqual(
      expect.objectContaining({ _tag: "Failure", failure: expect.stringContaining("Jive answers no server of the organization jive-sh to this job") }),
    );
  });

  test("fails on an answer outside the contract, which is not the same as no server", function* () {
    const { result } = yield* serverOf('""');
    expect(result).toEqual(expect.objectContaining({ _tag: "Failure", failure: "outside the contract" }));
  });
});
