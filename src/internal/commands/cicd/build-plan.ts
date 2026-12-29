import type { BuildPlan } from "jive-abstract-library";
import { makeBuildPlanCommand } from "../../common/command";
import { appGithubPagesModules } from "../../modules";
import { DEFAULT_RUNNER } from "../../public/manifest";

const BASE_BUILD_TARGET = "base";

/** Computes the plan-driven CI/CD `BuildPlan` for a GitHub Pages static site package. */
export function computeBuildPlan(): BuildPlan {
  return {
    tasks: [{ id: BASE_BUILD_TARGET, runsOn: DEFAULT_RUNNER, requiredSecrets: [] }],
    ordering: "parallel",
    assemble: { runsOn: DEFAULT_RUNNER, requiredSecrets: [] },
  };
}

export const buildPlan = makeBuildPlanCommand(
  "build-plan",
  "validate the package manifest and print the CI/CD build plan as JSON for Jive's context job",
  function* () {
    yield* (yield* appGithubPagesModules.Package).load();
    return computeBuildPlan();
  },
);
