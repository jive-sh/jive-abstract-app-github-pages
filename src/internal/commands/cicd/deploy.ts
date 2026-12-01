import { makeDeployCommand } from "../../common/command";
import { appGithubPagesModules } from "../../modules";

export const deploy = makeDeployCommand(
  "deploy",
  "publish the built site through Jive and wait for GitHub Pages to serve it",
  function* ({ environment, context }) {
    yield* (yield* appGithubPagesModules.Deployer).deploy({ environment, context });
  },
);
