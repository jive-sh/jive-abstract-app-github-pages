import { Array as Arr, Duration, Effect, Option } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { siteFileLimits } from "jive-resource-provider-static-site-host";
import { ABSTRACT_KEY, resolvedSiteDeployTarget, type AppGithubPagesConfig } from "../../public/manifest";
import { appGithubPagesModules } from "../index";
import type { BuiltFile } from "../site/interface";
import type { SiteAddress, SitePublication } from "../static-site-host/interface";
import type { DeployInput, IDeployer } from "./interface";

/** How often the deploy asks whether GitHub Pages serves the published revision, and how long it waits in all. */
export const BUILD_POLL_INTERVAL = Duration.seconds(5);
export const BUILD_TIMEOUT = Duration.minutes(10);

/**
 * The files to stage, split into calls each within what one `stageFiles` call carries (`siteFileLimits`), in the
 * site's order. Each file must fit one call on its own; `deploy` refuses a site with one that doesn't first.
 */
export function stagingBatches<File extends { readonly size: number }>(files: ReadonlyArray<File>): ReadonlyArray<ReadonlyArray<File>> {
  const batches: Array<Array<File>> = [];
  let batch: Array<File> = [];
  let bytes = 0;
  for (const file of files) {
    if (batch.length > 0 && (batch.length >= siteFileLimits.mostStagedFiles || bytes + file.size > siteFileLimits.mostStagedBytes)) {
      batches.push(batch);
      batch = [];
      bytes = 0;
    }
    batch.push(file);
    bytes += file.size;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}

/** Why the built site can't be published within `siteFileLimits`, or none. */
function limitsProblem(config: AppGithubPagesConfig, files: ReadonlyArray<BuiltFile>): Option.Option<string> {
  const { mostFiles, mostStagedBytes, longestPath } = siteFileLimits;
  if (files.length > mostFiles) return Option.some(`${config.outputDir} holds ${files.length} files, more than the ${mostFiles} a site may have`);
  return Option.orElse(
    Option.map(
      Arr.findFirst(files, ({ size }) => size > mostStagedBytes),
      ({ path, size }) => `${config.outputDir}/${path} is ${size} bytes, larger than the ${mostStagedBytes} a file of a site may be`,
    ),
    () =>
      Option.map(
        Arr.findFirst(files, ({ path }) => path.length > longestPath),
        ({ path }) => `${config.outputDir}/${path.slice(0, 100)}… has a path longer than the ${longestPath} characters a file of a site may have`,
      ),
  );
}

export class DeployerImpl
  extends implementing(appGithubPagesModules.Deployer).uses(appGithubPagesModules.Package, appGithubPagesModules.Site, appGithubPagesModules.StaticSiteHost)
  implements IDeployer
{
  *deploy(input: DeployInput): EffectGen<void, string> {
    const { Package, Site, StaticSiteHost } = this.dependencies;
    const { context, environment } = input;
    const packageJson = yield* Package.load();
    const config = packageJson.jive[ABSTRACT_KEY];
    const maybeTarget = resolvedSiteDeployTarget(packageJson.jive.cicd);
    if (Option.isNone(maybeTarget) || maybeTarget.value.environment !== environment) {
      return yield* Effect.fail(
        `"${environment}" is not the environment this package deploys its site to${Option.isSome(maybeTarget) ? ` ("${maybeTarget.value.environment}")` : "; cicd.deploy.branches deploys nothing"}`,
      );
    }
    yield* Site.check(config);
    const built = yield* Site.blobs(config);
    const maybeProblem = limitsProblem(config, built);
    if (Option.isSome(maybeProblem)) return yield* Effect.fail(maybeProblem.value);

    const { owner, name } = context.repository;
    // Jive names an organization bound to a GitHub owner after that owner, as the shared pipeline's telemetry does.
    const site: SiteAddress = { organization: owner.toLowerCase(), site: `${owner}/${name}` };
    yield* Effect.log(`Reading what ${site.site} serves, through ${site.organization}'s static site host`);
    const served = yield* StaticSiteHost.publishedFiles(site);
    const known = new Set(served.files.map(({ sha }) => sha));
    const toStage = Arr.dedupeWith(
      built.filter(({ sha }) => !known.has(sha)),
      (left, right) => left.sha === right.sha,
    );
    const batches = stagingBatches(toStage);
    yield* Effect.log(
      `${toStage.length} of ${built.length} files in ${config.outputDir} have contents ${site.site} doesn't serve yet${batches.length > 0 ? `; staging them in ${batches.length} call${batches.length === 1 ? "" : "s"}` : ""}`,
    );
    for (const [index, batch] of batches.entries()) {
      const files: Array<{ readonly path: string; readonly bytes: Uint8Array }> = [];
      for (const { path } of batch) files.push({ path, bytes: yield* Site.contents(config, path) });
      yield* StaticSiteHost.stageFiles(site, files);
      yield* Effect.log(`Staged ${batch.length} files (${index + 1} of ${batches.length})`);
    }

    const revision = yield* StaticSiteHost.publish(site, {
      files: built.map(({ path, sha }) => ({ path, sha })),
      message: `Deploy ${site.site}@${context.sourceCommitSha} to ${environment}`,
      maybeExpectedHead: served.maybeHead,
    });
    yield* Effect.log(`${site.site} is published at ${revision} for ${environment}; waiting for GitHub Pages to serve it`);
    const publication = yield* this.awaitPublication(site, revision);
    if (publication.status === "failed") return yield* Effect.fail(`GitHub Pages could not build ${revision}: ${publication.reason}`);
    yield* Effect.log(`GitHub Pages serves ${revision}`);
  }

  /** Asks until GitHub Pages serves `revision` or fails to build it, for at most `BUILD_TIMEOUT`. */
  private *awaitPublication(site: SiteAddress, revision: string): EffectGen<SitePublication, string> {
    const { StaticSiteHost } = this.dependencies;
    const deadline = Duration.toMillis(BUILD_TIMEOUT);
    let waited = 0;
    for (;;) {
      const publication = yield* StaticSiteHost.publication(site, revision);
      if (publication.status !== "building") return publication;
      if (waited >= deadline) return yield* Effect.fail(`GitHub Pages had not finished building ${revision} after ${Duration.format(BUILD_TIMEOUT)}`);
      yield* Effect.sleep(BUILD_POLL_INTERVAL);
      waited += Duration.toMillis(BUILD_POLL_INTERVAL);
    }
  }
}
