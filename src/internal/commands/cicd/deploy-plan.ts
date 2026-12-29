import { Effect, Option, Record, Schema, pipe } from "effect";
import { DeployPlan, UnifiedDeployPlan, currentEnvironment, type CicdConfig, type PipelineContext } from "jive-abstract-library";
import { makePipelineCommand } from "../../common/command";
import { appGithubPagesModules } from "../../modules";
import { ABSTRACT_KEY, DEFAULT_DEPLOY_VERB, DEFAULT_RUNNER, resolvedSiteDeployTarget, type DeployTarget } from "../../public/manifest";
import { customDomainUrl, githubIoUrl } from "../../public/site-url";

const DEPLOY_ENVIRONMENT_ENV_VAR_NAME = "JIVE_DEPLOY_ENVIRONMENT";

/** Returns whether this pipeline run is eligible to deploy the GitHub Pages site in unified plan mode. */
export function isEligibleForSiteDeploy(context: PipelineContext, targetBranch: string): boolean {
  return (context.event.type === "COMMIT" || context.event.type === "DIRECT_WORKFLOW_RUN") && context.sourceBranch === targetBranch;
}

/** Formats a planned GitHub Pages site deployment into the unified `UnifiedDeployPlan` wire format. */
export function toUnifiedSiteDeployPlan(input: {
  readonly maybeCicd: Option.Option<CicdConfig>;
  readonly target: DeployTarget;
  readonly url: string;
}): UnifiedDeployPlan {
  const verb = Option.match(input.maybeCicd, {
    onNone: () => DEFAULT_DEPLOY_VERB,
    onSome: (cicd) => cicd.deploy.verb,
  });
  const runsOn = Option.match(input.maybeCicd, {
    onNone: () => DEFAULT_RUNNER,
    onSome: (cicd) => cicd.runsOn,
  });
  const requiredSecrets = Option.getOrElse(
    Option.flatMap(input.maybeCicd, (cicd) => Option.fromUndefinedOr(cicd.requiredSecrets)),
    () => [],
  );
  const ordering = Option.match(input.maybeCicd, {
    onNone: () => "sequential" as const,
    onSome: (cicd) => (cicd.deploy.sequentially ? ("sequential" as const) : ("parallel" as const)),
  });
  return {
    tasks: [
      {
        name: `${verb} ${input.target.environment}`,
        environment: input.target.environment,
        url: input.url,
        runsOn,
        requiredSecrets,
      },
    ],
    ordering,
  };
}

export const deployPlan = makePipelineCommand(
  "deploy-plan",
  "print the unified deploy plan (or, when JIVE_DEPLOY_ENVIRONMENT is set, the legacy per-environment deploy decision) as JSON",
  function* (context) {
    const { jive } = yield* (yield* appGithubPagesModules.Package).load();
    const maybeTarget = resolvedSiteDeployTarget(jive.cicd);
    const maybeEnvironment = yield* Effect.sync(() =>
      pipe(
        Record.get(currentEnvironment(), DEPLOY_ENVIRONMENT_ENV_VAR_NAME),
        Option.filter((value) => value.length > 0),
      ),
    );
    const { domain } = jive[ABSTRACT_KEY];
    const resolveSiteUrl = function* () {
      return Option.isSome(domain)
        ? customDomainUrl({ domain: domain.value, servesHttps: yield* (yield* appGithubPagesModules.HttpsProbe).servesHttps(domain.value) })
        : githubIoUrl(context.repository);
    };

    if (Option.isSome(maybeEnvironment)) {
      const environment = maybeEnvironment.value;
      if (Option.isNone(maybeTarget) || maybeTarget.value.environment !== environment) {
        return yield* Effect.fail(`"${environment}" is not the environment this package deploys its site to`);
      }
      const url = yield* resolveSiteUrl();
      yield* Effect.log(`${environment} is served at ${url}`);
      const encoded = yield* pipe(
        Schema.encodeUnknownEffect(DeployPlan, { onExcessProperty: "error" })({ deploy: true, url }),
        Effect.mapError((e) => `deploy-plan produced an invalid plan: ${e.message}`),
      );
      process.stdout.write(`${JSON.stringify(encoded)}\n`);
      return;
    }

    let unifiedPlan: UnifiedDeployPlan;
    if (Option.isNone(maybeTarget)) {
      yield* Effect.log("Skipping GitHub Pages deploy: cicd.deploy.branches deploys nothing");
      unifiedPlan = { tasks: [], ordering: "sequential" };
    } else if (!isEligibleForSiteDeploy(context, maybeTarget.value.branch)) {
      yield* Effect.log(
        `Skipping GitHub Pages deploy: branch "${context.sourceBranch}" on event ${context.event.type} does not deploy to ${maybeTarget.value.environment}`,
      );
      unifiedPlan = { tasks: [], ordering: "sequential" };
    } else {
      const url = yield* resolveSiteUrl();
      yield* Effect.log(`${maybeTarget.value.environment} is served at ${url}`);
      unifiedPlan = toUnifiedSiteDeployPlan({ maybeCicd: jive.cicd, target: maybeTarget.value, url });
    }

    const encoded = yield* pipe(
      Schema.encodeUnknownEffect(UnifiedDeployPlan, { onExcessProperty: "error" })(unifiedPlan),
      Effect.mapError((e) => `deploy-plan produced an invalid unified plan: ${e.message}`),
    );
    process.stdout.write(`${JSON.stringify(encoded)}\n`);
  },
);
