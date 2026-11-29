import { Effect, Redacted } from "effect";
import type { EffectGen } from "effective-modules";
import { DEPLOY_TOKEN_SECRET } from "../public/manifest";

/**
 * The deploy token, which the pipeline exports into the environment because the package lists it in
 * `cicd.requiredSecrets`. Read once, at the hook's boundary, and passed on as a `Redacted` value so it never
 * reaches a log.
 */
export function* readDeployToken(): EffectGen<Redacted.Redacted<string>, string> {
  const token = process.env[DEPLOY_TOKEN_SECRET];
  if (token === undefined || token === "") {
    return yield* Effect.fail(
      `${DEPLOY_TOKEN_SECRET} is not set. Jive's pipeline exports it for this hook when package.json lists it in `
      + `jive.cicd.requiredSecrets: its deploy job gets it from Jive's server, minted from Jive's GitHub App installed on `
      + `the repository's GitHub organization, and its Setup Secrets step says why when Jive refuses it`,
    );
  }
  return Redacted.make(token);
}
