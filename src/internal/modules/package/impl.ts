import { Effect, FileSystem, Predicate, Schema, SchemaIssue, pipe } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { loadPackageJson } from "jive-abstract-library";
import { PackageJsonSchema, crossFieldErrors, type PackageJson } from "../../public/manifest";
import { appGithubPagesModules } from "../index";
import type { IPackage } from "./interface";

const formatSchemaError = SchemaIssue.makeFormatterDefault();

export class PackageImpl extends implementing(appGithubPagesModules.Package).uses(FileSystem.FileSystem) implements IPackage {
  *load(): EffectGen<PackageJson, string> {
    const fs = this.getDependency(FileSystem.FileSystem);
    const packageJson = yield* pipe(loadPackageJson(PackageJsonSchema), Effect.provideService(FileSystem.FileSystem, fs));
    const rawText = yield* pipe(
      fs.readFileString("package.json"),
      Effect.mapError((e) => `Cannot read package.json: ${e.message}`),
    );
    const rawParsed: unknown = yield* Effect.try({
      try: (): unknown => JSON.parse(rawText),
      catch: (e) => `package.json is not valid JSON: ${e instanceof Error ? e.message : String(e)}`,
    });
    if (Predicate.isObject(rawParsed) && "jive" in rawParsed) {
      yield* pipe(
        Schema.decodeUnknownEffect(PackageJsonSchema.fields.jive, { onExcessProperty: "error" })(rawParsed["jive"]),
        Effect.catchTag("SchemaError", (e) => Effect.fail(`package.json does not match the abstract's schema:\n${formatSchemaError(e.issue)}`)),
      );
    }
    const errors = crossFieldErrors(packageJson);
    if (errors.length > 0) {
      return yield* Effect.fail(`package.json is inconsistent:\n${errors.map((error) => `  - ${error}`).join("\n")}`);
    }
    return packageJson;
  }
}
