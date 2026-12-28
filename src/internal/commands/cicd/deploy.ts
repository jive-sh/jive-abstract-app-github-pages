import { Effect, Option } from "effect";
import { OSPlatform } from "jive-abstract-library";
import { makeDeployCommand } from "../../common/command";
import { appGithubPagesModules } from "../../modules";

const ACTIONS_ID_TOKEN_REQUEST_URL = "ACTIONS_ID_TOKEN_REQUEST_URL";
const ACTIONS_ID_TOKEN_REQUEST_TOKEN = "ACTIONS_ID_TOKEN_REQUEST_TOKEN";

export const deploy = makeDeployCommand(
  "deploy",
  "request an ephemeral deploy key directly from the organization's server via `jive org`, push the built site to gh-pages, and wait for GitHub Pages to serve it",
  function* ({ environment, context }) {
    const os = yield* OSPlatform;
    const maybeUrl = Option.filter(yield* os.readEnv(ACTIONS_ID_TOKEN_REQUEST_URL), (value) => value.trim() !== "");
    const maybeToken = Option.filter(yield* os.readEnv(ACTIONS_ID_TOKEN_REQUEST_TOKEN), (value) => value.trim() !== "");
    if (Option.isNone(maybeUrl) || Option.isNone(maybeToken)) {
      return yield* Effect.fail(
        `${ACTIONS_ID_TOKEN_REQUEST_URL} and ${ACTIONS_ID_TOKEN_REQUEST_TOKEN} are not set; this deploy runs in a GitHub Actions job with id-token: write`,
      );
    }
    yield* Effect.try({
      try: () => new URL(maybeUrl.value),
      catch: () => `${ACTIONS_ID_TOKEN_REQUEST_URL} is not a URL`,
    });
    yield* (yield* appGithubPagesModules.Deployer).deploy({
      environment,
      context,
    });
  },
);
