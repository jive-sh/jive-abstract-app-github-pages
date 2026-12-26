import { Effect } from "effect";
import { runLibraryHook } from "jive-abstract-library";
import { makeCicdCommand } from "../../common/command";
import { appGithubPagesModules } from "../../modules";
import { ABSTRACT_KEY } from "../../public/manifest";

export const audit = makeCicdCommand(
  "audit",
  "type-check, test, lint and format-check the package's own code, then check the build left a site ready to publish: index.html, .nojekyll and the CNAME file the config asks for",
  function* () {
    yield* runLibraryHook("audit");
    const config = (yield* (yield* appGithubPagesModules.Package).load()).jive[ABSTRACT_KEY];
    yield* (yield* appGithubPagesModules.Site).check(config);
    yield* Effect.log(`${config.outputDir} is ready to publish`);
  },
);
