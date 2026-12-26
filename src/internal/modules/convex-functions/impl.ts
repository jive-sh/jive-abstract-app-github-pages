import { ConvexHttpClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import { Effect, Match, Redacted, pipe } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { type AnswerSchema, decodeAnswer } from "../../common/server-answer";
import { appGithubPagesModules } from "../index";
import type { ConvexFunctionCall, IConvexFunctions } from "./interface";

export class ConvexFunctionsImpl extends implementing(appGithubPagesModules.ConvexFunctions) implements IConvexFunctions {
  *call<S extends AnswerSchema>(input: ConvexFunctionCall<S>): EffectGen<S["Type"], string> {
    const { deploymentUrl, kind, path, args } = input;
    const answer = yield* Effect.tryPromise({
      // Convex types an answer any; it stays unknown until the caller's schema has decoded it.
      try: (): Promise<unknown> => {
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
    return yield* decodeAnswer({
      schema: input.answer,
      wrongShape: (problem) => `${path} on ${deploymentUrl} answered in a shape this abstract doesn't read:\n${problem}`,
    })(answer);
  }
}
