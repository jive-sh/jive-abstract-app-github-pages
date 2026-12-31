import { Option } from "effect";
import { OSPlatform, buildPackageManifest } from "jive-abstract-library";
import { makeCicdCommand } from "../../common/command";
import { appGithubPagesModules } from "../../modules";
import { validateAppGithubPagesManifestIn } from "../../modules/package/impl";
import { ABSTRACT_KEY, PackageJsonSchema } from "../../public/manifest";

export const build = makeCicdCommand(
  "build",
  "validate package.json, write package.schema.json, run `bun run build`, verify dist/index.html, and add the CNAME and .nojekyll files GitHub Pages reads",
  function* () {
    const rootDir = yield* (yield* OSPlatform).getCurrentDirectory();
    const manifestInput = { rootDir, schema: PackageJsonSchema, maybeJsonSchema: Option.none() };
    const packageJson = yield* buildPackageManifest(manifestInput, validateAppGithubPagesManifestIn(rootDir));
    yield* (yield* appGithubPagesModules.Site).build(packageJson.jive[ABSTRACT_KEY]);
  },
);
