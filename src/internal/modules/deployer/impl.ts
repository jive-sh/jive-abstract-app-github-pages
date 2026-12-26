import { Duration, Effect, Option } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { PUBLISHING_BRANCH } from "../../common/constants";
import { ABSTRACT_KEY, siteDeployTarget } from "../../public/manifest";
import { appGithubPagesModules } from "../index";
import type { IdTokenRequest } from "../github-actions-id-token/interface";
import type { OrganizationServer } from "../organization-directory/interface";
import type { SitePublication } from "../organization-sites/interface";
import type { DeployInput, IDeployer } from "./interface";

/** How often the deploy asks whether GitHub Pages serves the published commit, and how long it waits in all. */
export const BUILD_POLL_INTERVAL = Duration.seconds(5);
export const BUILD_TIMEOUT = Duration.minutes(10);

export class DeployerImpl
  extends implementing(appGithubPagesModules.Deployer).uses(
    appGithubPagesModules.Package,
    appGithubPagesModules.Site,
    appGithubPagesModules.OrganizationDirectory,
    appGithubPagesModules.OrganizationSites,
  )
  implements IDeployer
{
  *deploy(input: DeployInput): EffectGen<void, string> {
    const { Package, Site, OrganizationDirectory, OrganizationSites } = this.dependencies;
    const { context, environment, idTokenRequest } = input;
    const packageJson = yield* Package.load();
    const config = packageJson.jive[ABSTRACT_KEY];
    const maybeTarget = siteDeployTarget(packageJson.jive.cicd);
    if (Option.isNone(maybeTarget) || maybeTarget.value.environment !== environment) {
      return yield* Effect.fail(
        `"${environment}" is not the environment this package deploys its site to${Option.isSome(maybeTarget) ? ` ("${maybeTarget.value.environment}")` : "; cicd.deploy.branches deploys nothing"}`,
      );
    }
    yield* Site.check(config);
    const archive = yield* Site.archive(config);

    const { owner, name } = context.repository;
    const repositoryName = `${owner}/${name}`;
    // Jive names an organization bound to a GitHub owner after that owner, and its server checks the same binding.
    const server = yield* OrganizationDirectory.serverOf({ organization: owner, idTokenRequest });
    yield* Effect.log(
      `Having ${server.organization}'s server publish ${config.outputDir} to ${repositoryName}'s ${PUBLISHING_BRANCH} branch for ${environment}`,
    );
    const revision = yield* OrganizationSites.publish({
      server,
      idTokenRequest,
      archive,
      message: `Deploy ${repositoryName}@${context.sourceCommitSha} to ${environment}`,
    });
    yield* Effect.log(`${PUBLISHING_BRANCH} holds the site at ${revision}; waiting for GitHub Pages to serve it`);
    const publication = yield* this.awaitPublication({ server, idTokenRequest, revision });
    if (publication.status === "failed") return yield* Effect.fail(`GitHub Pages could not build ${revision}: ${publication.reason}`);
    yield* Effect.log(`GitHub Pages serves ${revision}`);
  }

  /** Asks until GitHub Pages serves `revision` or fails to build it, for at most `BUILD_TIMEOUT`. */
  private *awaitPublication(input: {
    readonly server: OrganizationServer;
    readonly idTokenRequest: IdTokenRequest;
    readonly revision: string;
  }): EffectGen<SitePublication, string> {
    const { OrganizationSites } = this.dependencies;
    const deadline = Duration.toMillis(BUILD_TIMEOUT);
    let waited = 0;
    for (;;) {
      const publication = yield* OrganizationSites.publication(input);
      if (publication.status !== "building") return publication;
      if (waited >= deadline) return yield* Effect.fail(`GitHub Pages had not finished building ${input.revision} after ${Duration.format(BUILD_TIMEOUT)}`);
      yield* Effect.sleep(BUILD_POLL_INTERVAL);
      waited += Duration.toMillis(BUILD_POLL_INTERVAL);
    }
  }
}
