import { Effect } from "effect";
import { OSPlatform } from "jive-abstract-library";
import { makeCicdCommand } from "../../common/command";
import { PACKAGE_SCHEMA_FILE, writePackageJsonSchema } from "../../common/package-schema";
import { appGithubPagesModules } from "../../modules";
import { ABSTRACT_KEY, PackageJsonSchema } from "../../public/manifest";

export const build = makeCicdCommand(
  "build",
  "validate package.json, run the package's build script, add the CNAME and .nojekyll files GitHub Pages reads, and write package.schema.json",
  function* () {
    const config = (yield* (yield* appGithubPagesModules.Package).load()).jive[ABSTRACT_KEY];
    yield* (yield* appGithubPagesModules.Site).build(config);
    const rootDir = yield* (yield* OSPlatform).getCurrentDirectory();
    if (yield* writePackageJsonSchema({ rootDir, schema: PackageJsonSchema })) {
      yield* Effect.log(`Updated ${PACKAGE_SCHEMA_FILE}`);
    }
  },
);
