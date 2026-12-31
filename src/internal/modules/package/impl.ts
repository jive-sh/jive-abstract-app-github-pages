import { Effect, FileSystem, Predicate, Schema, SchemaIssue, pipe } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { loadPackageJson, type PackageManifestValidator } from "jive-abstract-library";
import { resolve } from "node:path";
import { JiveBlockSchema, PackageJsonSchema, crossFieldErrors, type PackageJson } from "../../public/manifest";
import { appGithubPagesModules } from "../index";
import type { IPackage } from "./interface";

const formatSchemaError = SchemaIssue.makeFormatterDefault();

/**
 * Validates the decoded `jive-abstract-app-github-pages` manifest in `rootDir`: rejects unknown keys under `jive`
 * (including removed `buildScript` / `outputDir` fields and `preview` / `previews`) and checks cross-field rules.
 */
export function validateAppGithubPagesManifestIn(rootDir: string): PackageManifestValidator<PackageJson> {
  return (packageJson) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const rawText = yield* pipe(
        fs.readFileString(resolve(rootDir, "package.json")),
        Effect.mapError((e) => `Cannot read package.json: ${e.message}`),
      );
      const rawParsed: unknown = yield* Effect.try({
        try: (): unknown => JSON.parse(rawText),
        catch: (e) => `package.json is not valid JSON: ${e instanceof Error ? e.message : String(e)}`,
      });
      if (Predicate.isObject(rawParsed) && "jive" in rawParsed) {
        yield* pipe(
          Schema.decodeUnknownEffect(JiveBlockSchema, { onExcessProperty: "error" })(rawParsed["jive"]),
          Effect.catchTag("SchemaError", (e) => Effect.fail(`package.json does not match the abstract's schema:\n${formatSchemaError(e.issue)}`)),
        );
      }
      const errors = crossFieldErrors(packageJson);
      if (errors.length > 0) {
        return yield* Effect.fail(`package.json is inconsistent:\n${errors.map((error) => `  - ${error}`).join("\n")}`);
      }
    });
}

/** Validates the decoded `jive-abstract-app-github-pages` manifest in the current working directory. */
export function validateAppGithubPagesManifest(packageJson: PackageJson): Effect.Effect<void, string, FileSystem.FileSystem> {
  return validateAppGithubPagesManifestIn(".")(packageJson);
}

export class PackageImpl extends implementing(appGithubPagesModules.Package).uses(FileSystem.FileSystem) implements IPackage {
  *load(): EffectGen<PackageJson, string> {
    const fs = this.getDependency(FileSystem.FileSystem);
    const packageJson = yield* pipe(loadPackageJson(PackageJsonSchema), Effect.provideService(FileSystem.FileSystem, fs));
    yield* pipe(validateAppGithubPagesManifest(packageJson), Effect.provideService(FileSystem.FileSystem, fs));
    return packageJson;
  }
}
