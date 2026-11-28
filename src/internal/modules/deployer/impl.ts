import { Duration, Effect, Option } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { PUBLISHING_BRANCH, PUBLISHING_PATH } from "../../common/constants";
import { ABSTRACT_KEY, DEPLOY_TOKEN_SECRET, siteDeployTarget } from "../../public/manifest";
import { appGithubPagesModules } from "../index";
import type { PagesApiInput, PagesBuild, PagesSite } from "../pages-api/interface";
import type { Publication, PublishInput } from "../publishing-branch/interface";
import type { DeployInput, IDeployer } from "./interface";

/** How often the deploy reads the latest build while waiting, and how long it waits in all. */
export const BUILD_POLL_INTERVAL = Duration.seconds(5);
export const BUILD_TIMEOUT = Duration.minutes(10);

const FINAL_BUILD_STATUSES = ["built", "errored"];

/** Why a repository's Pages settings would not serve the publishing branch, or nothing when they would. */
function sourceProblem(site: PagesSite): Option.Option<string> {
  const source = Option.getOrUndefined(site.source);
  const buildType = Option.getOrUndefined(site.buildType);
  if (buildType === "legacy" && source?.branch === PUBLISHING_BRANCH && source.path === PUBLISHING_PATH) return Option.none();
  return Option.some(`its Pages source is ${buildType === "workflow"
    ? "GitHub Actions"
    : source === undefined ? "not set" : `the branch ${source.branch} at ${source.path}`}, not the branch ${PUBLISHING_BRANCH} at ${PUBLISHING_PATH}`);
}

export class DeployerImpl extends implementing(appGithubPagesModules.Deployer)
  .uses(appGithubPagesModules.Package, appGithubPagesModules.Site, appGithubPagesModules.PublishingBranch, appGithubPagesModules.PagesApi)
  implements IDeployer {
  *deploy(input: DeployInput): EffectGen<void, string> {
    const { Package, Site, PublishingBranch, PagesApi } = this.dependencies;
    const { context, environment, token } = input;
    const packageJson = yield* Package.load();
    const config = packageJson.jive[ABSTRACT_KEY];
    const target = siteDeployTarget(packageJson.jive.cicd);
    if (Option.isNone(target) || target.value.environment !== environment) {
      return yield* Effect.fail(`"${environment}" is not the environment this package deploys its site to${Option.isSome(target) ? ` ("${target.value.environment}")` : "; cicd.deploy.branches deploys nothing"}`);
    }
    yield* Site.check(config);

    const { owner, name } = context.repository;
    const repositoryName = `${owner}/${name}`;
    const api: PagesApiInput = { repository: context.repository, token };
    const publishInput: PublishInput = {
      siteDir: config.outputDir,
      remote: { url: `https://github.com/${repositoryName}.git`, token: Option.some(token) },
      branch: PUBLISHING_BRANCH,
      message: `Deploy ${repositoryName}@${context.sourceCommitSha} to ${environment}`,
      newCommitWhenUnchanged: false,
    };
    yield* Effect.log(`Publishing ${config.outputDir} to ${repositoryName}'s ${PUBLISHING_BRANCH} branch for ${environment}`);
    const publication = yield* PublishingBranch.publish(publishInput);

    const site = yield* PagesApi.getSite(api);
    const settings = `https://github.com/${repositoryName}/settings/pages`;
    if (Option.isNone(site)) {
      return yield* Effect.fail(`${repositoryName} has no GitHub Pages site, so GitHub serves nothing from ${PUBLISHING_BRANCH}. Enabling one needs a repository administrator, which the deploy token is not: at ${settings}, set the source to "Deploy from a branch", ${PUBLISHING_BRANCH}, ${PUBLISHING_PATH}`);
    }
    const problem = sourceProblem(site.value);
    if (Option.isSome(problem)) {
      return yield* Effect.fail(`${repositoryName}'s GitHub Pages would not serve what this deploy published: ${problem.value}. Changing it needs a repository administrator, which the deploy token is not: at ${settings}, set the source to "Deploy from a branch", ${PUBLISHING_BRANCH}, ${PUBLISHING_PATH}`);
    }

    const awaited = yield* this.commitToAwait({ api, publication, publishInput });
    if (Option.isNone(awaited)) {
      yield* Effect.log(`GitHub Pages has already built ${publication.commitSha}; ${site.value.htmlUrl} serves it`);
      return;
    }
    const build = yield* this.awaitBuild({ api, commitSha: awaited.value });
    if (build.status !== "built") {
      return yield* Effect.fail(`GitHub Pages could not build ${awaited.value}: ${Option.getOrElse(build.errorMessage, () => `its build ended "${build.status}"`)}`);
    }
    yield* Effect.log(`GitHub Pages built ${awaited.value}; ${site.value.htmlUrl} serves it`);
  }

  /**
   * The commit whose Pages build the deploy waits for, or none when GitHub has already built the site. A push starts
   * the build, so a new commit is awaited as it is. When the branch already held this site, nothing was pushed: a
   * build of it that is built or still running is the one, and otherwise (its build failed, or none ever ran) the
   * deploy pushes the same site again as a new commit, which starts a new build.
   */
  private *commitToAwait(input: { readonly api: PagesApiInput; readonly publication: Publication; readonly publishInput: PublishInput }): EffectGen<Option.Option<string>, string> {
    const { PagesApi, PublishingBranch } = this.dependencies;
    const { commitSha, changed } = input.publication;
    if (changed) return Option.some(commitSha);
    const latest = yield* PagesApi.latestBuild(input.api);
    if (Option.isSome(latest) && latest.value.commit === commitSha) {
      if (latest.value.status === "built") return Option.none();
      if (latest.value.status !== "errored") return Option.some(commitSha);
    }
    yield* Effect.log(`${PUBLISHING_BRANCH} already holds this site at ${commitSha}, but GitHub Pages ${Option.match(latest, {
      onNone: () => "has never built it",
      onSome: (build) => build.commit === commitSha ? "failed to build it" : `last built ${build.commit}`,
    })}; pushing it again to start a new build`);
    const republished = yield* PublishingBranch.publish({ ...input.publishInput, newCommitWhenUnchanged: true });
    return Option.some(republished.commitSha);
  }

  private *awaitBuild(input: { readonly api: PagesApiInput; readonly commitSha: string }): EffectGen<PagesBuild, string> {
    const { PagesApi } = this.dependencies;
    const deadline = Duration.toMillis(BUILD_TIMEOUT);
    let waited = 0;
    for (;;) {
      const latest = yield* PagesApi.latestBuild(input.api);
      if (Option.isSome(latest) && latest.value.commit === input.commitSha && FINAL_BUILD_STATUSES.includes(latest.value.status)) {
        return latest.value;
      }
      if (waited >= deadline) {
        return yield* Effect.fail(Option.isSome(latest) && latest.value.commit === input.commitSha
          ? `GitHub Pages had not finished building ${input.commitSha} after ${Duration.format(BUILD_TIMEOUT)}; its build is ${latest.value.status}`
          : `GitHub Pages started no build of ${input.commitSha} in ${Duration.format(BUILD_TIMEOUT)}; the latest build is ${Option.match(latest, {
            onNone: () => "none",
            onSome: (build) => `of ${build.commit}, ${build.status}`,
          })}. A push starts a build only when ${DEPLOY_TOKEN_SECRET} is a token other than the job's GITHUB_TOKEN`);
      }
      yield* Effect.sleep(BUILD_POLL_INTERVAL);
      waited += Duration.toMillis(BUILD_POLL_INTERVAL);
    }
  }
}
