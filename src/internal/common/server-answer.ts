import { Effect, Schema, SchemaIssue, flow, pipe } from "effect";
import type { HttpClientResponse } from "effect/http";

const formatSchemaError = SchemaIssue.makeFormatterDefault();

/** A schema that decodes a server's answer with nothing but the answer. */
export type AnswerSchema = Schema.Top & { readonly DecodingServices: never };

/** What a server's answer must be, and the failure when it is something else. */
export interface AnswerContract<S extends AnswerSchema> {
  readonly schema: S;
  /** The failure for an answer the schema refuses. `problem` says what was expected and where, and never quotes the answer. */
  readonly wrongShape: (problem: string) => string;
}

/** Decodes what a server answered, before anything reads it. */
export const decodeAnswer = <S extends AnswerSchema>(contract: AnswerContract<S>): ((answer: unknown) => Effect.Effect<S["Type"], string>) =>
  flow(
    Schema.decodeUnknownEffect(contract.schema),
    Effect.mapError((e) => contract.wrongShape(formatSchemaError(e.issue))),
  );

/** Reads an HTTP response's JSON body and decodes it; `notJson` is the failure for a body that is not JSON. */
export const decodeJsonBody = <S extends AnswerSchema>(
  input: AnswerContract<S> & { readonly response: HttpClientResponse.HttpClientResponse; readonly notJson: string },
): Effect.Effect<S["Type"], string> =>
  pipe(
    input.response.json,
    Effect.mapError(() => input.notJson),
    Effect.flatMap(decodeAnswer(input)),
  );
