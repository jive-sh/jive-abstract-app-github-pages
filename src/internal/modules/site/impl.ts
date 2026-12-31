import { Effect, FileSystem, Option, pipe } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { OSPlatform, SPAWN_PROCESS_DEFAULTS } from "jive-abstract-library";
import { join, posix } from "node:path";
import { SITE_FILES, SITE_INDEX_FILE } from "../../common/constants";
import { gitBlobSha } from "../../common/git-blob";
import { ABSTRACT_KEY, SITE_BUILD_SCRIPT, SITE_OUTPUT_DIR, type AppGithubPagesConfig } from "../../public/manifest";
import { appGithubPagesModules } from "../index";
import type { BuiltFile, ISite } from "./interface";

export class SiteImpl extends implementing(appGithubPagesModules.Site).uses(OSPlatform, FileSystem.FileSystem) implements ISite {
  *build(config: AppGithubPagesConfig): EffectGen<void, string> {
    yield* Effect.log(`Building the site: bun run ${SITE_BUILD_SCRIPT}`);
    const { exitCode } = yield* this.dependencies.OSPlatform.spawnProcess({
      ...SPAWN_PROCESS_DEFAULTS,
      command: "bun",
      args: ["run", SITE_BUILD_SCRIPT],
      stdout: "inherit",
      stderr: "inherit",
    });
    if (exitCode !== 0) return yield* Effect.fail(`bun run ${SITE_BUILD_SCRIPT} exited with code ${exitCode}`);

    const outputDir = yield* this.outputDir();
    const indexPath = join(outputDir, SITE_INDEX_FILE);
    const displayIndex = join(SITE_OUTPUT_DIR, SITE_INDEX_FILE);
    if (!(yield* this.exists(indexPath))) {
      return yield* Effect.fail(
        `bun run ${SITE_BUILD_SCRIPT} wrote no ${displayIndex}, which GitHub Pages serves at the site's root; ensure the "${SITE_BUILD_SCRIPT}" script writes its output into "${SITE_OUTPUT_DIR}/"`,
      );
    }

    const cnamePath = join(outputDir, SITE_FILES.customDomain);
    const displayCname = join(SITE_OUTPUT_DIR, SITE_FILES.customDomain);
    const maybeNamed = yield* this.namedDomain(cnamePath);
    if (Option.isSome(config.domain)) {
      if (Option.isSome(maybeNamed) && maybeNamed.value !== config.domain.value) {
        yield* Effect.logWarning(`${displayCname} named "${maybeNamed.value}"; replaced with jive.${ABSTRACT_KEY}.domain, "${config.domain.value}"`);
      }
      yield* this.write(cnamePath, `${config.domain.value}\n`);
    } else if (Option.isSome(maybeNamed)) {
      yield* Effect.logWarning(
        `Removed ${displayCname}, which named "${maybeNamed.value}": jive.${ABSTRACT_KEY}.domain is null, so the site is served without a custom domain`,
      );
      yield* pipe(
        this.getDependency(FileSystem.FileSystem).remove(cnamePath),
        Effect.mapError((e) => `Cannot remove ${displayCname}: ${e.message}`),
      );
    }
    yield* this.write(join(outputDir, SITE_FILES.disableJekyll), "");
    yield* Effect.log(`Built the site into ${SITE_OUTPUT_DIR}${Option.isSome(config.domain) ? `, for ${config.domain.value}` : ""}`);
  }

  *check(config: AppGithubPagesConfig): EffectGen<void, string> {
    const outputDir = yield* this.outputDir();
    const problems: Array<string> = [];
    for (const file of [SITE_INDEX_FILE, SITE_FILES.disableJekyll]) {
      const path = join(outputDir, file);
      if (!(yield* this.exists(path))) problems.push(`${join(SITE_OUTPUT_DIR, file)} is missing`);
    }
    const cnamePath = join(outputDir, SITE_FILES.customDomain);
    const displayCname = join(SITE_OUTPUT_DIR, SITE_FILES.customDomain);
    const maybeNamed = yield* this.namedDomain(cnamePath);
    if (Option.isSome(config.domain)) {
      if (Option.isNone(maybeNamed)) {
        problems.push(`${displayCname} is missing, so GitHub Pages would not serve the site at ${config.domain.value}`);
      } else if (maybeNamed.value !== config.domain.value) {
        problems.push(`${displayCname} names "${maybeNamed.value}", not jive.${ABSTRACT_KEY}.domain "${config.domain.value}"`);
      }
    } else if (Option.isSome(maybeNamed)) {
      problems.push(`${displayCname} names "${maybeNamed.value}", but jive.${ABSTRACT_KEY}.domain is null`);
    }
    if (problems.length > 0) {
      return yield* Effect.fail(
        `${SITE_OUTPUT_DIR} is not a site ready to publish; run jive:cicd:build:\n${problems.map((problem) => `  - ${problem}`).join("\n")}`,
      );
    }
  }

  *files(): EffectGen<ReadonlyArray<string>, string> {
    const outputDir = yield* this.outputDir();
    const discovered = yield* this.siteFiles({
      root: outputDir,
      relative: "",
    });
    return [...discovered].sort();
  }

  *blobs(): EffectGen<ReadonlyArray<BuiltFile>, string> {
    const built: Array<BuiltFile> = [];
    // One file in memory at a time: a site may be larger than is worth holding whole.
    for (const path of yield* this.files()) {
      const bytes = yield* this.contents(path);
      built.push({ path, sha: gitBlobSha(bytes), size: bytes.byteLength });
    }
    return built;
  }

  *contents(path: string): EffectGen<Uint8Array, string> {
    const outputDir = yield* this.outputDir();
    const file = join(outputDir, path);
    return yield* pipe(
      this.getDependency(FileSystem.FileSystem).readFile(file),
      Effect.mapError((e) => `Cannot read ${join(SITE_OUTPUT_DIR, path)}: ${e.message}`),
    );
  }

  private *outputDir(): EffectGen<string, string> {
    const rootDir = yield* this.dependencies.OSPlatform.getCurrentDirectory();
    return join(rootDir, SITE_OUTPUT_DIR);
  }

  /** Every file under `root`/`relative`, as a path relative to `root` with "/" between folders. */
  private *siteFiles(input: { readonly root: string; readonly relative: string }): EffectGen<ReadonlyArray<string>, string> {
    const folder = join(input.root, input.relative);
    const entries = yield* pipe(
      this.getDependency(FileSystem.FileSystem).readDirectoryEntries(folder),
      Effect.mapError((e) => `Cannot list ${join(SITE_OUTPUT_DIR, input.relative)}: ${e.message}`),
    );
    const files: Array<string> = [];
    for (const entry of entries) {
      const relative = posix.join(input.relative, entry.name);
      if (entry.name === ".git") {
        return yield* Effect.fail(`${join(SITE_OUTPUT_DIR, relative)} is a .git entry; the built site may not contain Git metadata`);
      }
      if (entry.type === "File") files.push(relative);
      else if (entry.type === "Directory") files.push(...(yield* this.siteFiles({ root: input.root, relative })));
      else return yield* Effect.fail(`${join(SITE_OUTPUT_DIR, relative)} is a ${entry.type}, not a file; the site may hold only files and folders`);
    }
    return files;
  }

  private *exists(path: string): EffectGen<boolean, string> {
    return yield* pipe(
      this.getDependency(FileSystem.FileSystem).exists(path),
      Effect.mapError((e) => `Cannot check for ${path}: ${e.message}`),
    );
  }

  /** The domain the CNAME file at `path` names, without the space around it; none when there is no such file. */
  private *namedDomain(path: string): EffectGen<Option.Option<string>, string> {
    if (!(yield* this.exists(path))) return Option.none();
    const text = yield* pipe(
      this.getDependency(FileSystem.FileSystem).readFileString(path),
      Effect.mapError((e) => `Cannot read ${path}: ${e.message}`),
    );
    return Option.some(text.trim());
  }

  private *write(path: string, text: string): EffectGen<void, string> {
    yield* pipe(
      this.getDependency(FileSystem.FileSystem).writeFileString(path, text),
      Effect.mapError((e) => `Cannot write ${path}: ${e.message}`),
    );
  }
}
