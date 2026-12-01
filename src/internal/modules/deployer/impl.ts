import { Duration, Effect, Option } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { ABSTRACT_KEY, siteDeployTarget } from "../../public/manifest";
import { appGithubPagesModules } from "../index";
import type { PipelineSession } from "../jive-sites/interface";
import type { DeployInput, IDeployer } from "./interface";

/** How often the deploy asks whether the site is served while waiting, and how long it waits in all. */
export const BUILD_POLL_INTERVAL = Duration.seconds(5);
export const BUILD_TIMEOUT = Duration.minutes(10);

export class DeployerImpl extends implementing(appGithubPagesModules.Deployer)
  .uses(appGithubPagesModules.Package, appGithubPagesModules.Site, appGithubPagesModules.SiteArchive, appGithubPagesModules.JiveSites)
  implements IDeployer {
  *deploy(input: DeployInput): EffectGen<void, string> {
    const { Package, Site, SiteArchive, JiveSites } = this.dependencies;
    const { context, environment } = input;
    const packageJson = yield* Package.load();
    const config = packageJson.jive[ABSTRACT_KEY];
    const target = siteDeployTarget(packageJson.jive.cicd);
    if (Option.isNone(target) || target.value.environment !== environment) {
      return yield* Effect.fail(`"${environment}" is not the environment this package deploys its site to${Option.isSome(target) ? ` ("${target.value.environment}")` : "; cicd.deploy.branches deploys nothing"}`);
    }
    yield* Site.check(config);

    const repositoryName = `${context.repository.owner}/${context.repository.name}`;
    const { archive, files } = yield* SiteArchive.pack(config.outputDir);
    yield* Effect.log(`Packed ${config.outputDir}: ${files} files, ${archive.byteLength} bytes`);
    const session = yield* JiveSites.signIn();
    const archiveId = yield* JiveSites.upload({ session, archive });
    yield* Effect.log(`Jive has the archive; publishing it as ${repositoryName}'s site for ${environment}`);
    const revision = yield* JiveSites.publish({ session, archiveId, message: `Deploy ${repositoryName}@${context.sourceCommitSha} to ${environment}` });
    yield* Effect.log(`Published ${revision}; waiting for GitHub Pages to serve it`);
    yield* this.awaitServed({ session, revision });
    yield* Effect.log(`GitHub Pages serves ${revision}`);
  }

  private *awaitServed(input: { readonly session: PipelineSession; readonly revision: string }): EffectGen<void, string> {
    const { JiveSites } = this.dependencies;
    const deadline = Duration.toMillis(BUILD_TIMEOUT);
    for (let waited = 0; ; waited += Duration.toMillis(BUILD_POLL_INTERVAL)) {
      const publication = yield* JiveSites.publication(input);
      if (publication.status === "served") return;
      if (publication.status === "failed") return yield* Effect.fail(`GitHub Pages could not build ${input.revision}: ${publication.reason}`);
      if (waited >= deadline) return yield* Effect.fail(`GitHub Pages had not built ${input.revision} after ${Duration.format(BUILD_TIMEOUT)}; rerunning this deploy waits for it again`);
      yield* Effect.sleep(BUILD_POLL_INTERVAL);
    }
  }
}
