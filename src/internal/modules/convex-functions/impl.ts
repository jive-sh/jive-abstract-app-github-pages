import { ConvexHttpClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import { Effect, Match, Redacted, Schema, SchemaIssue, pipe } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { appGithubPagesModules } from "../index";
import type { ConvexFunctionCall, IConvexFunctions } from "./interface";

const formatSchemaError = SchemaIssue.makeFormatterDefault();

export class ConvexFunctionsImpl extends implementing(appGithubPagesModules.ConvexFunctions) implements IConvexFunctions {
  *call<S extends Schema.Top & { readonly DecodingServices: never }>(input: ConvexFunctionCall<S>): EffectGen<S["Type"], string> {
    const { deploymentUrl, kind, path, args } = input;
    const answer = yield* Effect.tryPromise({
      try: () => {
        // The deployment's own console output belongs to its logs, not the job's.
        const client = new ConvexHttpClient(deploymentUrl, { logger: false });
        client.setAuth(Redacted.value(input.bearer));
        return pipe(
          Match.value(kind),
          Match.when("query", () => client.query(makeFunctionReference<"query">(path), args)),
          Match.when("mutation", () => client.mutation(makeFunctionReference<"mutation">(path), args)),
          Match.when("action", () => client.action(makeFunctionReference<"action">(path), args)),
          Match.exhaustive,
        );
      },
      catch: (error) => `${path} on ${deploymentUrl} failed: ${error instanceof Error ? error.message : String(error)}`,
    });
    return yield* pipe(
      Schema.decodeUnknownEffect(input.answer)(answer),
      Effect.mapError((e) => `${path} on ${deploymentUrl} answered in a shape this abstract doesn't read:\n${formatSchemaError(e.issue)}`),
    );
  }
}
