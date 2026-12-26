import type { Redacted } from "effect";
import type { EffectGen } from "effective-modules";
import type { AnswerSchema } from "../../common/server-answer";

/** One call of a Convex deployment's public function, signed in with a bearer token its `auth.config.ts` trusts. */
export interface ConvexFunctionCall<S extends AnswerSchema> {
  /** The deployment's API address, e.g. "https://api.jive.sh" or "https://<name>.convex.cloud". */
  readonly deploymentUrl: string;
  readonly kind: "query" | "mutation" | "action";
  /** The function's name, e.g. "organizationBuildPlan:authenticatedUrl". */
  readonly path: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly bearer: Redacted.Redacted<string>;
  /** The function's answer, decoded before the caller sees it. */
  readonly answer: S;
}

/** Convex's own HTTP client (`ConvexHttpClient`), as Effect. */
export interface IConvexFunctions {
  /** Runs the function and decodes its answer; fails with the deployment's error message, which names no token. */
  call<S extends AnswerSchema>(input: ConvexFunctionCall<S>): EffectGen<S["Type"], string>;
}
