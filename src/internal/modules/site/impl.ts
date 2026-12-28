import { Effect, FileSystem, Option, pipe } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { OSPlatform, SPAWN_PROCESS_DEFAULTS } from "jive-abstract-library";
import { join, posix } from "node:path";
import { SITE_FILES, SITE_INDEX_FILE } from "../../common/constants";
import { gitBlobSha } from "../../common/git-blob";
import { ABSTRACT_KEY, type AppGithubPagesConfig } from "../../public/manifest";
import { appGithubPagesModules } from "../index";
import type { BuiltFile, ISite } from "./interface";

export class SiteImpl extends implementing(appGithubPagesModules.Site).uses(OSPlatform, FileSystem.FileSystem) implements ISite {
  *build(config: AppGithubPagesConfig): EffectGen<void, string> {
    yield* Effect.log(`Building the site: bun run ${config.buildScript}`);
    const { exitCode } = yield* this.dependencies.OSPlatform.spawnProcess({
      ...SPAWN_PROCESS_DEFAULTS,
      command: "bun",
      args: ["run", config.buildScript],
      stdout: "inherit",
      stderr: "inherit",
    });
    if (exitCode !== 0) return yield* Effect.fail(`bun run ${config.buildScript} exited with code ${exitCode}`);

    const index = join(config.outputDir, SITE_INDEX_FILE);
    if (!(yield* this.exists(index))) {
      return yield* Effect.fail(
        `bun run ${config.buildScript} wrote no ${index}, which GitHub Pages serves at the site's root; is jive.${ABSTRACT_KEY}.outputDir "${config.outputDir}" where it writes the site?`,
      );
    }

    const cname = join(config.outputDir, SITE_FILES.customDomain);
    const maybeNamed = yield* this.namedDomain(cname);
    if (Option.isSome(config.domain)) {
      if (Option.isSome(maybeNamed) && maybeNamed.value !== config.domain.value) {
        yield* Effect.logWarning(`${cname} named "${maybeNamed.value}"; replaced with jive.${ABSTRACT_KEY}.domain, "${config.domain.value}"`);
      }
      yield* this.write(cname, `${config.domain.value}\n`);
    } else if (Option.isSome(maybeNamed)) {
      yield* Effect.logWarning(
        `Removed ${cname}, which named "${maybeNamed.value}": jive.${ABSTRACT_KEY}.domain is null, so the site is served without a custom domain`,
      );
      yield* pipe(
        this.getDependency(FileSystem.FileSystem).remove(cname),
        Effect.mapError((e) => `Cannot remove ${cname}: ${e.message}`),
      );
    }
    yield* this.write(join(config.outputDir, SITE_FILES.disableJekyll), "");
    yield* Effect.log(`Built the site into ${config.outputDir}${Option.isSome(config.domain) ? `, for ${config.domain.value}` : ""}`);
  }

  *check(config: AppGithubPagesConfig): EffectGen<void, string> {
    const problems: Array<string> = [];
    for (const file of [SITE_INDEX_FILE, SITE_FILES.disableJekyll]) {
      const path = join(config.outputDir, file);
      if (!(yield* this.exists(path))) problems.push(`${path} is missing`);
    }
    const cname = join(config.outputDir, SITE_FILES.customDomain);
    const maybeNamed = yield* this.namedDomain(cname);
    if (Option.isSome(config.domain)) {
      if (Option.isNone(maybeNamed)) {
        problems.push(`${cname} is missing, so GitHub Pages would not serve the site at ${config.domain.value}`);
      } else if (maybeNamed.value !== config.domain.value) {
        problems.push(`${cname} names "${maybeNamed.value}", not jive.${ABSTRACT_KEY}.domain "${config.domain.value}"`);
      }
    } else if (Option.isSome(maybeNamed)) {
      problems.push(`${cname} names "${maybeNamed.value}", but jive.${ABSTRACT_KEY}.domain is null`);
    }
    if (problems.length > 0) {
      return yield* Effect.fail(
        `${config.outputDir} is not a site ready to publish; run jive:cicd:build:\n${problems.map((problem) => `  - ${problem}`).join("\n")}`,
      );
    }
  }

  *files(config: AppGithubPagesConfig): EffectGen<ReadonlyArray<string>, string> {
    const discovered = yield* this.siteFiles({
      root: config.outputDir,
      relative: "",
    });
    return [...discovered].sort();
  }

  *blobs(config: AppGithubPagesConfig): EffectGen<ReadonlyArray<BuiltFile>, string> {
    const built: Array<BuiltFile> = [];
    // One file in memory at a time: a site may be larger than is worth holding whole.
    for (const path of yield* this.files(config)) {
      const bytes = yield* this.contents(config, path);
      built.push({ path, sha: gitBlobSha(bytes), size: bytes.byteLength });
    }
    return built;
  }

  *contents(config: AppGithubPagesConfig, path: string): EffectGen<Uint8Array, string> {
    const file = join(config.outputDir, path);
    return yield* pipe(
      this.getDependency(FileSystem.FileSystem).readFile(file),
      Effect.mapError((e) => `Cannot read ${file}: ${e.message}`),
    );
  }

  /** Every file under `root`/`relative`, as a path relative to `root` with "/" between folders. */
  private *siteFiles(input: { readonly root: string; readonly relative: string }): EffectGen<ReadonlyArray<string>, string> {
    const folder = join(input.root, input.relative);
    const entries = yield* pipe(
      this.getDependency(FileSystem.FileSystem).readDirectoryEntries(folder),
      Effect.mapError((e) => `Cannot list ${folder}: ${e.message}`),
    );
    const files: Array<string> = [];
    for (const entry of entries) {
      const relative = posix.join(input.relative, entry.name);
      if (entry.name === ".git") {
        return yield* Effect.fail(`${join(input.root, relative)} is a .git entry; the built site may not contain Git metadata`);
      }
      if (entry.type === "File") files.push(relative);
      else if (entry.type === "Directory") files.push(...(yield* this.siteFiles({ root: input.root, relative })));
      else return yield* Effect.fail(`${join(input.root, relative)} is a ${entry.type}, not a file; the site may hold only files and folders`);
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
