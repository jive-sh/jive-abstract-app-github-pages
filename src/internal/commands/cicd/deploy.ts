import { makeDeployCommand } from "../../common/command";
import { readIdTokenRequest } from "../../common/id-token-request";
import { appGithubPagesModules } from "../../modules";

export const deploy = makeDeployCommand(
  "deploy",
  "have the organization's server publish the built site to the gh-pages branch, and wait for GitHub Pages to serve it",
  function* ({ environment, context }) {
    const idTokenRequest = yield* readIdTokenRequest();
    yield* (yield* appGithubPagesModules.Deployer).deploy({ environment, context, idTokenRequest });
  },
);
