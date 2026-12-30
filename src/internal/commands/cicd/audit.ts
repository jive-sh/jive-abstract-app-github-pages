import { Effect } from "effect";
import { OSPlatform, runLibraryHook } from "jive-abstract-library";
import { makeCicdCommand } from "../../common/command";
import { CLI_CMD_NAME } from "../../common/constants";
import { checkPackageJsonSchema } from "../../common/package-schema";
import { appGithubPagesModules } from "../../modules";
import { ABSTRACT_KEY, PackageJsonSchema } from "../../public/manifest";

export const audit = makeCicdCommand(
  "audit",
  "validate package.json and package.schema.json, type-check, test, lint and format-check the package's own code, then check the build left a site ready to publish: index.html, .nojekyll and the CNAME file the config asks for",
  function* () {
    const packageJson = yield* (yield* appGithubPagesModules.Package).load();
    const rootDir = yield* (yield* OSPlatform).getCurrentDirectory();
    yield* checkPackageJsonSchema({
      rootDir,
      packageJsonSchemaRef: packageJson.$schema,
      schema: PackageJsonSchema,
      cliName: CLI_CMD_NAME,
    });
    yield* runLibraryHook("audit");
    const config = packageJson.jive[ABSTRACT_KEY];
    yield* (yield* appGithubPagesModules.Site).check(config);
    yield* Effect.log(`${config.outputDir} is ready to publish`);
  },
);
