import { expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { decodeAnswer } from "./server-answer";

const decode = decodeAnswer({ schema: Schema.Struct({ value: Schema.NonEmptyString }), wrongShape: (problem) => `not a token: ${problem}` });

test("decodes an answer that has the contract's shape", async () => {
  expect(await Effect.runPromise(decode({ value: "the-token", count: 1 }))).toEqual({ value: "the-token" });
});

// An answer can hold a token under a name or a type nobody expected, and a failure is printed to the job's log.
test.each([
  { name: "a string", answer: "the-token", problem: "Expected object" },
  { name: "the token under another name", answer: { token: "the-token" }, problem: 'Missing key\n  at ["value"]' },
  { name: "the token in a list", answer: { value: ["the-token"] }, problem: 'Expected string\n  at ["value"]' },
])("says what is wrong with $name without quoting it", async ({ answer, problem }) => {
  expect(await Effect.runPromise(Effect.flip(decode(answer)))).toBe(`not a token: ${problem}`);
});
