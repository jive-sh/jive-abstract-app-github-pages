import { describe, expect, test } from "bun:test";
import { Option, Schema } from "effect";
import { BuildPlan, CicdSchema, UnifiedDeployPlan, type PipelineContext } from "jive-abstract-library";
import { siteAuditPhase } from "./audit";
import { computeBuildPlan } from "./build-plan";
import { isEligibleForSiteDeploy, toUnifiedSiteDeployPlan } from "./deploy-plan";

const decodeBuildPlan = Schema.decodeUnknownSync(BuildPlan, { onExcessProperty: "error" });
const encodeBuildPlan = Schema.encodeUnknownSync(BuildPlan, { onExcessProperty: "error" });
const decodeUnifiedDeployPlan = Schema.decodeUnknownSync(UnifiedDeployPlan, { onExcessProperty: "error" });
const encodeUnifiedDeployPlan = Schema.encodeUnknownSync(UnifiedDeployPlan, { onExcessProperty: "error" });

function contextFor(input: { readonly sourceBranch: string; readonly event: PipelineContext["event"] }): PipelineContext {
  return {
    provider: "Github",
    repository: { owner: "jive-sh", name: "docs" },
    sourceBranch: input.sourceBranch,
    sourceCommitSha: "1a2b3c4d5e6f708192a3b4c5d6e7f80912345678",
    event: input.event,
  };
}

describe("computeBuildPlan", () => {
  test("emits a valid single-target base BuildPlan with strict excess-property validation", () => {
    const plan = computeBuildPlan();
    const encoded = encodeBuildPlan(plan);
    expect(encoded).toEqual({
      tasks: [{ id: "base", runsOn: "ubuntu-latest", requiredSecrets: [] }],
      ordering: "parallel",
    });
    expect(decodeBuildPlan(encoded)).toEqual(plan);
  });
});

describe("siteAuditPhase", () => {
  test("declares the github-pages-site audit phase with Always trigger", () => {
    expect(siteAuditPhase.id).toBe("github-pages-site");
    expect(siteAuditPhase.timingStep).toBe("audit:site");
    expect(siteAuditPhase.trigger._tag).toBe("Always");
  });
});

describe("isEligibleForSiteDeploy", () => {
  test.each([
    { name: "COMMIT on main", sourceBranch: "main", event: { type: "COMMIT" as const }, targetBranch: "main", eligible: true },
    { name: "DIRECT_WORKFLOW_RUN on main", sourceBranch: "main", event: { type: "DIRECT_WORKFLOW_RUN" as const }, targetBranch: "main", eligible: true },
    { name: "COMMIT on a feature branch", sourceBranch: "feat/pages", event: { type: "COMMIT" as const }, targetBranch: "main", eligible: false },
    {
      name: "DIRECT_WORKFLOW_RUN on a feature branch",
      sourceBranch: "feat/pages",
      event: { type: "DIRECT_WORKFLOW_RUN" as const },
      targetBranch: "main",
      eligible: false,
    },
    {
      name: "PULL_REQUEST targeting main",
      sourceBranch: "main",
      event: { type: "PULL_REQUEST" as const, id: "42", destinationBranch: "main" },
      targetBranch: "main",
      eligible: false,
    },
    { name: "COMMIT on custom legacy target branch", sourceBranch: "release", event: { type: "COMMIT" as const }, targetBranch: "release", eligible: true },
  ])("$name -> $eligible", ({ sourceBranch, event, targetBranch, eligible }) => {
    expect(isEligibleForSiteDeploy(contextFor({ sourceBranch, event }), targetBranch)).toBe(eligible);
  });
});

describe("toUnifiedSiteDeployPlan", () => {
  test("emits a valid UnifiedDeployPlan for a migrated package without jive.cicd", () => {
    const plan = toUnifiedSiteDeployPlan({
      maybeCicd: Option.none(),
      target: { branch: "main", environment: "Production" },
      url: "https://docs.jive.sh/",
    });
    const encoded = encodeUnifiedDeployPlan(plan);
    expect(encoded).toEqual({
      tasks: [
        {
          name: "Deploy to Production",
          environment: "Production",
          url: "https://docs.jive.sh/",
          runsOn: "ubuntu-latest",
          requiredSecrets: [],
        },
      ],
      ordering: "sequential",
    });
    expect(decodeUnifiedDeployPlan(encoded)).toEqual(plan);
  });

  test("honors legacy jive.cicd verb, runner, ordering, and environment when present", () => {
    const cicd = Schema.decodeUnknownSync(CicdSchema)({
      deploy: { verb: "Publish to", branches: { release: ["Pages"] }, previews: false, sequentially: false },
      runsOnPullRequests: true,
      runsOn: "ubuntu-24.04",
      requiredSecrets: [],
    });
    const plan = toUnifiedSiteDeployPlan({
      maybeCicd: Option.some(cicd),
      target: { branch: "release", environment: "Pages" },
      url: "https://jive-sh.github.io/docs/",
    });
    const encoded = encodeUnifiedDeployPlan(plan);
    expect(encoded).toEqual({
      tasks: [
        {
          name: "Publish to Pages",
          environment: "Pages",
          url: "https://jive-sh.github.io/docs/",
          runsOn: "ubuntu-24.04",
          requiredSecrets: [],
        },
      ],
      ordering: "parallel",
    });
    expect(decodeUnifiedDeployPlan(encoded)).toEqual(plan);
  });

  test("validates an empty UnifiedDeployPlan with strict excess-property validation", () => {
    const empty = { tasks: [], ordering: "sequential" as const };
    expect(decodeUnifiedDeployPlan(encodeUnifiedDeployPlan(empty))).toEqual(empty);
  });
});
