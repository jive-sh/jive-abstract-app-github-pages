import { makeDeployCommand } from "../../common/command";
import { requirePipelineIdentity } from "../../common/pipeline-identity";
import { appGithubPagesModules } from "../../modules";

export const deploy = makeDeployCommand(
  "deploy",
  "publish the built site through the organization's static-site-host connector (jive org <owner> on static-site-host.site), and wait for GitHub Pages to serve it",
  function* ({ environment, context }) {
    yield* requirePipelineIdentity();
    yield* (yield* appGithubPagesModules.Deployer).deploy({ environment, context });
  },
);
