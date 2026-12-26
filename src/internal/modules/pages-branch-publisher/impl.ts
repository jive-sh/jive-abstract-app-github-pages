import { Effect, FileSystem, Layer, Option, Redacted, Result, pipe } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { OSPlatform, SPAWN_PROCESS_DEFAULTS, currentEnvironment, type IOSPlatform } from "jive-abstract-library";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { SITE_FILES } from "../../common/constants";
import { appGithubPagesModules } from "../index";
import type { IPagesBranchPublisher, PublishBranchInput } from "./interface";
import {
  COMMIT_SHA_PATTERN,
  GITHUB_SSH_KNOWN_HOSTS,
  buildGitSshCommand,
  githubSshRemote,
  redactSecrets,
  validatePagesBranch,
  validatePagesRepository,
} from "./validation";

const GIT_AUTHOR_NAME = "Jive Deploy";
const GIT_AUTHOR_EMAIL = "deploy@jive.sh";
const GIT_COMMAND_TIMEOUT_MS = 120_000;

/** Environment variables stripped so the caller's checkout, ssh-agent, or global git config never affects the push. */
function isStrippedGitEnv(name: string): boolean {
  const upper = name.toUpperCase();
  return upper.startsWith("GIT_") || upper === "SSH_AUTH_SOCK" || upper === "SSH_AGENT_PID";
}

/** Hermetic environment for git commands in the isolated temporary repository. */
function gitEnvironment(input: { readonly keyFile: string; readonly knownHostsFile: string }): Readonly<Record<string, string>> {
  const inherited = Object.fromEntries(Object.entries(currentEnvironment()).filter(([name]) => !isStrippedGitEnv(name)));
  const nullConfig = process.platform === "win32" ? "NUL" : "/dev/null";
  return {
    ...inherited,
    GIT_CONFIG_GLOBAL: nullConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_SSH_COMMAND: buildGitSshCommand(input),
    GIT_AUTHOR_NAME,
    GIT_AUTHOR_EMAIL,
    GIT_COMMITTER_NAME: GIT_AUTHOR_NAME,
    GIT_COMMITTER_EMAIL: GIT_AUTHOR_EMAIL,
  };
}

function ensureTrailingNewline(value: string): string {
  return value.endsWith("\n") ? value : `${value}\n`;
}

export interface PagesBranchPublisherOptions {
  /** Resolves a validated `<owner>/<name>` repository to the Git remote URL. Production always uses `githubSshRemote`. */
  readonly remoteUrlOf: (repository: string) => Result.Result<string, string>;
  /** Overrides the parent temp directory (used by local tests; production uses `RUNNER_TEMP` then `os.tmpdir()`). */
  readonly maybeTempRoot: Option.Option<string>;
}

const PRODUCTION_OPTIONS: PagesBranchPublisherOptions = {
  remoteUrlOf: githubSshRemote,
  maybeTempRoot: Option.none(),
};

function* publishWith(input: {
  readonly osPlatform: IOSPlatform;
  readonly fs: FileSystem.FileSystem;
  readonly options: PagesBranchPublisherOptions;
  readonly request: PublishBranchInput;
}): EffectGen<string, string> {
  const { osPlatform, fs, options, request } = input;
  const secrets = [request.deployKey];
  const repository = yield* Effect.fromResult(validatePagesRepository(request.repository));
  const branch = yield* Effect.fromResult(
    validatePagesBranch({
      branch: request.branch,
      maybeSourceBranch: Option.some(request.sourceBranch),
    }),
  );
  const remoteUrl = yield* Effect.fromResult(options.remoteUrlOf(repository));

  const maybeRunnerTemp = Option.isSome(options.maybeTempRoot) ? options.maybeTempRoot : yield* osPlatform.readEnv("RUNNER_TEMP");
  const parentTempDir = Option.getOrElse(maybeRunnerTemp, () => tmpdir());
  const tempDir = yield* pipe(
    fs.makeTempDirectory({
      directory: parentTempDir,
      prefix: "jive-gh-pages-",
    }),
    Effect.mapError((e) => `Cannot create temporary directory for GitHub Pages push: ${e.message}`),
  );

  const runInsideTempDir = Effect.gen(function* () {
    yield* pipe(
      fs.chmod(tempDir, 0o700),
      Effect.mapError((e) => `Cannot secure temporary directory for GitHub Pages push: ${e.message}`),
    );
    const keyFile = join(tempDir, "deploy_key");
    const knownHostsFile = join(tempDir, "known_hosts");
    const repoDir = join(tempDir, "site-repo");

    yield* pipe(
      fs.writeFileString(keyFile, ensureTrailingNewline(Redacted.value(request.deployKey)), { mode: 0o600 }),
      Effect.mapError((e) => `Cannot write temporary deploy key file: ${redactSecrets(e.message, secrets)}`),
    );
    yield* pipe(
      fs.chmod(keyFile, 0o600),
      Effect.mapError((e) => `Cannot set 0600 permissions on temporary deploy key file: ${redactSecrets(e.message, secrets)}`),
    );
    yield* pipe(
      fs.writeFileString(knownHostsFile, GITHUB_SSH_KNOWN_HOSTS, {
        mode: 0o600,
      }),
      Effect.mapError((e) => `Cannot write temporary known_hosts file: ${e.message}`),
    );
    yield* pipe(
      fs.makeDirectory(repoDir, { recursive: true }),
      Effect.mapError((e) => `Cannot create temporary site directory: ${e.message}`),
    );

    const createdDirs = new Set<string>([repoDir]);
    for (const relative of request.files) {
      const destination = join(repoDir, relative);
      const destinationDir = dirname(destination);
      if (!createdDirs.has(destinationDir)) {
        yield* pipe(
          fs.makeDirectory(destinationDir, { recursive: true }),
          Effect.mapError((e) => `Cannot create directory for ${relative}: ${e.message}`),
        );
        createdDirs.add(destinationDir);
      }
      yield* pipe(
        fs.copyFile(join(request.outputDir, relative), destination),
        Effect.mapError((e) => `Cannot stage ${relative} for GitHub Pages push: ${e.message}`),
      );
    }

    const nojekyllPath = join(repoDir, SITE_FILES.disableJekyll);
    const hasNojekyll = yield* pipe(
      fs.exists(nojekyllPath),
      Effect.mapError((e) => `Cannot check for ${SITE_FILES.disableJekyll}: ${e.message}`),
    );
    if (!hasNojekyll) {
      yield* pipe(
        fs.writeFileString(nojekyllPath, ""),
        Effect.mapError((e) => `Cannot write ${SITE_FILES.disableJekyll}: ${e.message}`),
      );
    }

    const env = gitEnvironment({ keyFile, knownHostsFile });
    const runGit = (args: ReadonlyArray<string>, doing: string): Effect.Effect<string, string> =>
      Effect.gen(function* () {
        const result = yield* pipe(
          Effect.gen(() =>
            osPlatform.spawnProcess({
              ...SPAWN_PROCESS_DEFAULTS,
              command: "git",
              args,
              maybeCwd: Option.some(repoDir),
              maybeEnv: Option.some(env),
              stdout: "pipe",
              stderr: "pipe",
              maybeTimeoutMs: Option.some(GIT_COMMAND_TIMEOUT_MS),
            }),
          ),
          Effect.mapError((error) => `Cannot ${doing}: ${redactSecrets(error, secrets)}`),
        );
        if (result.exitCode !== 0) {
          const detail = redactSecrets(`${result.stderr}\n${result.stdout}`.trim(), secrets);
          return yield* Effect.fail(`Failed to ${doing} (git exited with code ${result.exitCode})${detail.length > 0 ? `: ${detail}` : ""}`);
        }
        return result.stdout.trim();
      });

    yield* runGit(["init", "--quiet"], "initialize temporary git repository");
    yield* runGit(["add", "--all"], "stage built site files");
    const treeSha = yield* runGit(["write-tree"], "write site tree");
    if (!COMMIT_SHA_PATTERN.test(treeSha)) {
      return yield* Effect.fail("Git produced an unexpected tree hash when staging the site");
    }

    const targetRef = `refs/heads/${branch}`;
    const lsRemote = yield* runGit(["ls-remote", "--heads", "--", remoteUrl, targetRef], `check ${branch} on ${repository}`);
    let maybeParent = Option.none<string>();
    if (lsRemote.length > 0) {
      yield* runGit(["fetch", "--quiet", "--depth=1", "--no-tags", "--", remoteUrl, targetRef], `fetch ${branch} from ${repository}`);
      const parentSha = yield* runGit(["rev-parse", "--verify", "FETCH_HEAD"], `read existing ${branch} head`);
      if (!COMMIT_SHA_PATTERN.test(parentSha)) {
        return yield* Effect.fail(`Git returned an unexpected commit hash for ${branch}`);
      }
      maybeParent = Option.some(parentSha);
    }

    const commitArgs = Option.match(maybeParent, {
      onNone: () => ["commit-tree", treeSha, "-m", request.message],
      onSome: (parentSha) => ["commit-tree", treeSha, "-p", parentSha, "-m", request.message],
    });
    const commitSha = yield* runGit(commitArgs, "commit built site");
    if (!COMMIT_SHA_PATTERN.test(commitSha)) {
      return yield* Effect.fail("Git produced an unexpected commit hash when committing the site");
    }

    yield* runGit(["push", "--quiet", "--", remoteUrl, `${commitSha}:${targetRef}`], `push ${branch} to ${repository}`);
    return commitSha;
  });

  // Always delete the temporary directory (including the 0600 deploy key and staged repo) on success, failure, or interruption.
  return yield* pipe(runInsideTempDir, Effect.ensuring(Effect.ignore(fs.remove(tempDir, { recursive: true, force: true }))));
}

/** Creates a `PagesBranchPublisher` layer with custom remote/temp options (used by local bare-repository tests). */
export function makePagesBranchPublisherLayer(
  options: PagesBranchPublisherOptions,
): Layer.Layer<typeof appGithubPagesModules.PagesBranchPublisher.Identifier, never, typeof OSPlatform.Identifier | FileSystem.FileSystem> {
  return Layer.effect(
    appGithubPagesModules.PagesBranchPublisher,
    Effect.gen(function* () {
      const osPlatform = yield* OSPlatform;
      const fs = yield* FileSystem.FileSystem;
      return {
        *publish(request: PublishBranchInput): EffectGen<string, string> {
          return yield* publishWith({ osPlatform, fs, options, request });
        },
      };
    }),
  );
}

export class PagesBranchPublisherImpl
  extends implementing(appGithubPagesModules.PagesBranchPublisher).uses(OSPlatform, FileSystem.FileSystem)
  implements IPagesBranchPublisher
{
  *publish(request: PublishBranchInput): EffectGen<string, string> {
    return yield* publishWith({
      osPlatform: this.dependencies.OSPlatform,
      fs: this.getDependency(FileSystem.FileSystem),
      options: PRODUCTION_OPTIONS,
      request,
    });
  }
}
