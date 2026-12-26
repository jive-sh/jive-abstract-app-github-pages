import { api, convexUrl } from "@jive-sh/server-client";
import { getFunctionName } from "convex/server";
import { Effect, Option, Schema } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { appGithubPagesModules } from "../index";
import type { IdTokenRequest } from "../github-actions-id-token/interface";
import type { IOrganizationDirectory, OrganizationServer } from "./interface";

/** The audience Jive's main server trusts a GitHub Actions ID token for: its `auth.config.ts`'s applicationID. */
export const MAIN_SERVER_AUDIENCE = "https://api.jive.sh";

const AUTHENTICATED_URL = getFunctionName(api.organizationBuildPlan.authenticatedUrl);

export class OrganizationDirectoryImpl
  extends implementing(appGithubPagesModules.OrganizationDirectory).uses(appGithubPagesModules.GithubActionsIdToken, appGithubPagesModules.ConvexFunctions)
  implements IOrganizationDirectory
{
  *serverOf(input: { readonly organization: string; readonly idTokenRequest: IdTokenRequest }): EffectGen<OrganizationServer, string> {
    const { GithubActionsIdToken, ConvexFunctions } = this.dependencies;
    const { organization } = input;
    const bearer = yield* GithubActionsIdToken.issue({ request: input.idTokenRequest, audience: MAIN_SERVER_AUDIENCE });
    const maybeUrl = yield* ConvexFunctions.call({
      deploymentUrl: convexUrl,
      kind: "query",
      path: AUTHENTICATED_URL,
      args: { name: organization },
      bearer,
      answer: Schema.OptionFromNullOr(Schema.NonEmptyString),
    });
    if (Option.isNone(maybeUrl)) {
      return yield* Effect.fail(
        `Jive answers no server of the organization ${organization} to this job. It answers only a deploy job of Jive's shared pipeline on main, after a push or a manual run. The repository must be registered to ${organization} or be unregistered with a GitHub owner ID bound to ${organization}. The organization must have a server.`,
      );
    }
    yield* Effect.log(`The organization ${organization}'s server is ${maybeUrl.value}`);
    return { organization, url: maybeUrl.value };
  }
}
