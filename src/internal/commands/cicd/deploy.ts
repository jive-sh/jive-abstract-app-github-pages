import { makeDeployCommand } from "../../common/command";
import { readIdTokenRequest } from "../../common/id-token-request";
import { appGithubPagesModules } from "../../modules";

export const deploy = makeDeployCommand(
  "deploy",
  "request an ephemeral deploy key from the organization's server, push the built site to gh-pages, and wait for GitHub Pages to serve it",
  function* ({ environment, context }) {
    const idTokenRequest = yield* readIdTokenRequest();
    yield* (yield* appGithubPagesModules.Deployer).deploy({
      environment,
      context,
      idTokenRequest,
    });
  },
);
