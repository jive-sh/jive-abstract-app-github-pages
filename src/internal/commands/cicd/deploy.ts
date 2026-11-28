import { makeDeployCommand } from "../../common/command";
import { readDeployToken } from "../../common/deploy-token";
import { appGithubPagesModules } from "../../modules";

export const deploy = makeDeployCommand(
  "deploy",
  "publish the built site to the gh-pages branch and wait for GitHub Pages to build it",
  function* ({ environment, context }) {
    const token = yield* readDeployToken();
    yield* (yield* appGithubPagesModules.Deployer).deploy({ environment, context, token });
  },
);
