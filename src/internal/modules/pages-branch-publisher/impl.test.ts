import { afterAll, beforeEach, describe, expect, test as buntest } from "bun:test";
import { BunFileSystem } from "@effect/platform-bun";
import { Array as Arr, Effect, Layer, Option, Redacted, Result, pipe } from "effect";
import { effunct, type EffectGen } from "effective-modules";
import { OSPlatform, OSPlatformImpl, type IOSPlatform, type SpawnProcessInput } from "jive-abstract-library";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { AppGithubPagesModules, appGithubPagesModules } from "../index";
import { PagesBranchPublisherImpl, makePagesBranchPublisherLayer } from "./impl";
import { COMMIT_SHA_PATTERN, GITHUB_SSH_KNOWN_HOSTS } from "./validation";

function test(name: string, body: () => EffectGen<void, unknown, never>) {
  buntest(name, async () => {
    await Effect.runPromise(effunct(body)());
  });
}

const cacheRoot = resolve(import.meta.dir, "../../../../node_modules/.cache/pages-branch-publisher-test");
const outputDir = join(cacheRoot, "dist");
const bareRepoDir = join(cacheRoot, "remote.git");
const tempRoot = join(cacheRoot, "temp root with spaces");
const callerCheckoutDir = join(cacheRoot, "caller-checkout");

const FAKE_DEPLOY_KEY = [
  "-----BEGIN OPENSSH PRIVATE KEY-----",
  "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW",
  "QyNTUxOQAAACBFAKEPRIVATEKEYMATERIAL1234567890ABCD",
  "-----END OPENSSH PRIVATE KEY-----",
].join("\n");

async function runGit(args: ReadonlyArray<string>, cwd: string) {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    env: {
      PATH: Option.getOrElse(Option.fromUndefinedOr(process.env["PATH"]), () => ""),
      HOME: cacheRoot,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { exitCode, stdout: stdout.trim(), stderr: stderr.trim() };
}

function writeSiteFiles(files: Readonly<Record<string, string>>) {
  rmSync(outputDir, { recursive: true, force: true });
  for (const [relative, content] of Object.entries(files)) {
    const full = join(outputDir, relative);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

beforeEach(async () => {
  rmSync(cacheRoot, { recursive: true, force: true });
  mkdirSync(tempRoot, { recursive: true });
  mkdirSync(bareRepoDir, { recursive: true });
  const initBare = await runGit(["init", "--bare", "--quiet", "--initial-branch=main"], bareRepoDir);
  expect(initBare.exitCode).toBe(0);

  // Seed a `main` branch in the bare repo so tests prove `main` is never touched.
  mkdirSync(callerCheckoutDir, { recursive: true });
  expect((await runGit(["init", "--quiet", "--initial-branch=main"], callerCheckoutDir)).exitCode).toBe(0);
  writeFileSync(join(callerCheckoutDir, "README.md"), "# source repo\n");
  expect((await runGit(["add", "README.md"], callerCheckoutDir)).exitCode).toBe(0);
  expect((await runGit(["commit", "--quiet", "-m", "Initial main commit"], callerCheckoutDir)).exitCode).toBe(0);
  expect((await runGit(["push", "--quiet", bareRepoDir, "main:refs/heads/main"], callerCheckoutDir)).exitCode).toBe(0);

  writeSiteFiles({
    "index.html": "<!doctype html><title>Docs v1</title>",
    ".nojekyll": "",
    CNAME: "docs.jive.sh\n",
    "_astro/page.js": "console.log('v1');\n",
    "guides/start/index.html": "<h1>Start</h1>",
  });
});

afterAll(() => {
  rmSync(cacheRoot, { recursive: true, force: true });
});

interface ObservedSpawn {
  readonly input: SpawnProcessInput;
  readonly maybeKeyMode: Option.Option<number>;
  readonly maybeKnownHosts: Option.Option<string>;
}

const matchGroup1 = (pattern: RegExp, text: string): Option.Option<string> =>
  pipe(
    Option.fromNullOr(pattern.exec(text)),
    Option.flatMap((found) => Arr.get(found, 1)),
  );

function spyOSPlatformLayer(observed: Array<ObservedSpawn>) {
  return Layer.effect(
    OSPlatform,
    Effect.gen(function* () {
      const real = yield* OSPlatform;
      const wrapped: IOSPlatform = {
        ...real,
        *spawnProcess(input: SpawnProcessInput) {
          const maybeSshCommand = Option.flatMap(input.maybeEnv, (env) => Option.fromUndefinedOr(env["GIT_SSH_COMMAND"]));
          const maybeKeyPath = Option.flatMap(maybeSshCommand, (cmd) => matchGroup1(/-i '([^']+)'/, cmd));
          const maybeKnownHostsPath = Option.flatMap(maybeSshCommand, (cmd) => matchGroup1(/UserKnownHostsFile='([^']+)'/, cmd));
          const maybeKeyMode = Option.flatMap(maybeKeyPath, (path) => (existsSync(path) ? Option.some(statSync(path).mode & 0o777) : Option.none()));
          const maybeKnownHosts = Option.flatMap(maybeKnownHostsPath, (path) => (existsSync(path) ? Option.some(readFileSync(path, "utf8")) : Option.none()));
          observed.push({ input, maybeKeyMode, maybeKnownHosts });
          return yield* real.spawnProcess(input);
        },
      };
      return wrapped;
    }),
  ).pipe(Layer.provide(OSPlatformImpl.Layer));
}

interface RunPublishInput {
  readonly files: ReadonlyArray<string>;
  readonly repository: string;
  readonly branch: string;
  readonly sourceBranch: string;
  readonly message: string;
  readonly observed: Array<ObservedSpawn>;
}

function defaultPublishInput(observed: Array<ObservedSpawn> = []): RunPublishInput {
  return {
    files: [".nojekyll", "CNAME", "_astro/page.js", "guides/start/index.html", "index.html"],
    repository: "jive-sh/docs",
    branch: "gh-pages",
    sourceBranch: "main",
    message: "Deploy jive-sh/docs@1a2b3c4 to Production",
    observed,
  };
}

function runPublish(input: RunPublishInput = defaultPublishInput()) {
  const layer = pipe(
    makePagesBranchPublisherLayer({
      remoteUrlOf: () => Result.succeed(`file://${bareRepoDir}`),
      maybeTempRoot: Option.some(tempRoot),
    }),
    Layer.provide(spyOSPlatformLayer(input.observed)),
    Layer.provide(BunFileSystem.layer),
  );
  return pipe(
    Effect.result(
      effunct(function* (): EffectGen<string, string, AppGithubPagesModules.PagesBranchPublisher> {
        return yield* (yield* appGithubPagesModules.PagesBranchPublisher).publish({
          outputDir,
          files: input.files,
          repository: input.repository,
          branch: input.branch,
          sourceBranch: input.sourceBranch,
          deployKey: Redacted.make(FAKE_DEPLOY_KEY),
          message: input.message,
        });
      })(),
    ),
    Effect.provide(layer),
  );
}

describe("PagesBranchPublisherImpl", () => {
  test("commits built files to gh-pages with a 0600 key, pins GitHub known_hosts, leaves main untouched, and cleans up temp dir", function* () {
    const mainBefore = (yield* Effect.promise(() => runGit(["rev-parse", "refs/heads/main"], bareRepoDir))).stdout;
    const observed: Array<ObservedSpawn> = [];
    const result = yield* runPublish(defaultPublishInput(observed));
    if (result._tag !== "Success") throw new Error(result.failure);

    const pushedSha = result.success;
    expect(COMMIT_SHA_PATTERN.test(pushedSha)).toBe(true);

    // Bare repo `gh-pages` points at exact returned SHA; `main` is completely untouched.
    const ghPagesHead = (yield* Effect.promise(() => runGit(["rev-parse", "refs/heads/gh-pages"], bareRepoDir))).stdout;
    const mainAfter = (yield* Effect.promise(() => runGit(["rev-parse", "refs/heads/main"], bareRepoDir))).stdout;
    expect(ghPagesHead).toBe(pushedSha);
    expect(mainAfter).toBe(mainBefore);

    // Commit tree contains exactly the built site files, including .nojekyll and CNAME, and commit message matches.
    const filesInTree = (yield* Effect.promise(() => runGit(["ls-tree", "-r", "--name-only", pushedSha], bareRepoDir))).stdout.split("\n");
    expect(filesInTree).toEqual([".nojekyll", "CNAME", "_astro/page.js", "guides/start/index.html", "index.html"]);
    expect((yield* Effect.promise(() => runGit(["show", `${pushedSha}:CNAME`], bareRepoDir))).stdout).toBe("docs.jive.sh");
    expect((yield* Effect.promise(() => runGit(["show", `${pushedSha}:index.html`], bareRepoDir))).stdout).toBe("<!doctype html><title>Docs v1</title>");
    expect((yield* Effect.promise(() => runGit(["log", "-1", "--format=%s", pushedSha], bareRepoDir))).stdout).toBe(
      "Deploy jive-sh/docs@1a2b3c4 to Production",
    );

    // Key file had 0600 permissions during git execution, known_hosts held GitHub's keys, and git config was isolated.
    expect(observed.length).toBeGreaterThan(0);
    for (const call of observed) {
      expect(call.maybeKeyMode).toEqual(Option.some(0o600));
      expect(call.maybeKnownHosts).toEqual(Option.some(GITHUB_SSH_KNOWN_HOSTS));
      const env = Option.getOrThrow(call.input.maybeEnv);
      expect(Option.fromUndefinedOr(env["GIT_CONFIG_GLOBAL"])).toEqual(Option.some("/dev/null"));
      expect(Option.fromUndefinedOr(env["GIT_CONFIG_NOSYSTEM"])).toEqual(Option.some("1"));
      expect(Option.fromUndefinedOr(env["GIT_TERMINAL_PROMPT"])).toEqual(Option.some("0"));
      expect(Option.fromUndefinedOr(env["SSH_AUTH_SOCK"])).toEqual(Option.none());
      const sshCommand = Option.getOrThrow(Option.fromUndefinedOr(env["GIT_SSH_COMMAND"]));
      expect(sshCommand).toContain("-o IdentitiesOnly=yes");
      expect(sshCommand).toContain("-o BatchMode=yes");
      expect(sshCommand).toContain("-o StrictHostKeyChecking=yes");
    }

    // Temp directory and key file are completely deleted after success.
    expect(readdirSync(tempRoot)).toEqual([]);
  });

  test("appends a clean commit on top of existing gh-pages and removes deleted files from previous deploys", function* () {
    const first = yield* runPublish({ ...defaultPublishInput(), message: "First deploy" });
    if (first._tag !== "Success") throw new Error(first.failure);

    writeSiteFiles({
      "index.html": "<!doctype html><title>Docs v2</title>",
      ".nojekyll": "",
      "new-page.html": "<p>v2</p>",
    });
    const second = yield* runPublish({
      ...defaultPublishInput(),
      files: [".nojekyll", "index.html", "new-page.html"],
      message: "Second deploy",
    });
    if (second._tag !== "Success") throw new Error(second.failure);

    expect(second.success).not.toBe(first.success);
    const parents = (yield* Effect.promise(() => runGit(["rev-list", "--parents", "-n", "1", second.success], bareRepoDir))).stdout.split(" ");
    expect(parents).toEqual([second.success, first.success]);

    const filesInTree = (yield* Effect.promise(() => runGit(["ls-tree", "-r", "--name-only", second.success], bareRepoDir))).stdout.split("\n");
    expect(filesInTree).toEqual([".nojekyll", "index.html", "new-page.html"]);
    expect(readdirSync(tempRoot)).toEqual([]);
  });

  test("adds .nojekyll defensively if absent from staged files", function* () {
    writeSiteFiles({ "index.html": "<h1>Hello</h1>" });
    const result = yield* runPublish({ ...defaultPublishInput(), files: ["index.html"] });
    if (result._tag !== "Success") throw new Error(result.failure);
    const filesInTree = (yield* Effect.promise(() => runGit(["ls-tree", "-r", "--name-only", result.success], bareRepoDir))).stdout.split("\n");
    expect(filesInTree).toEqual([".nojekyll", "index.html"]);
  });

  test("deletes the 0600 deploy key and redacts private key material when git push fails", function* () {
    const hookPath = join(bareRepoDir, "hooks", "pre-receive");
    writeFileSync(hookPath, '#!/bin/sh\necho "rejected with leaked key: QyNTUxOQAAACBFAKEPRIVATEKEYMATERIAL1234567890ABCD" >&2\nexit 1\n');
    chmodSync(hookPath, 0o755);

    const observed: Array<ObservedSpawn> = [];
    const result = yield* runPublish(defaultPublishInput(observed));
    expect(result._tag).toBe("Failure");
    if (result._tag !== "Failure") throw new Error("expected failure");

    // Temp key file existed during push and is completely deleted in finally even on push failure.
    expect(observed.some((call) => Option.contains(call.maybeKeyMode, 0o600))).toBe(true);
    expect(readdirSync(tempRoot)).toEqual([]);

    // Private key material never leaks into thrown/returned error messages.
    expect(result.failure).toContain("Failed to push gh-pages to jive-sh/docs");
    expect(result.failure).not.toContain("FAKEPRIVATEKEYMATERIAL");
    expect(result.failure).not.toContain("BEGIN OPENSSH PRIVATE KEY");
    expect(result.failure).toContain("[REDACTED]");
  });

  test("never modifies the caller's git checkout even when GIT_DIR is set in the environment", function* () {
    const callerHeadBefore = (yield* Effect.promise(() => runGit(["rev-parse", "HEAD"], callerCheckoutDir))).stdout;
    const maybePrevGitDir = Option.fromUndefinedOr(process.env["GIT_DIR"]);
    const maybePrevWorkTree = Option.fromUndefinedOr(process.env["GIT_WORK_TREE"]);
    process.env["GIT_DIR"] = join(callerCheckoutDir, ".git");
    process.env["GIT_WORK_TREE"] = callerCheckoutDir;
    try {
      const result = yield* runPublish();
      expect(result._tag).toBe("Success");
    } finally {
      Option.match(maybePrevGitDir, {
        onNone: () => {
          delete process.env["GIT_DIR"];
        },
        onSome: (value) => {
          process.env["GIT_DIR"] = value;
        },
      });
      Option.match(maybePrevWorkTree, {
        onNone: () => {
          delete process.env["GIT_WORK_TREE"];
        },
        onSome: (value) => {
          process.env["GIT_WORK_TREE"] = value;
        },
      });
    }
    const callerHeadAfter = (yield* Effect.promise(() => runGit(["rev-parse", "HEAD"], callerCheckoutDir))).stdout;
    const callerStatus = (yield* Effect.promise(() => runGit(["status", "--porcelain"], callerCheckoutDir))).stdout;
    expect(callerHeadAfter).toBe(callerHeadBefore);
    expect(callerStatus).toBe("");
  });

  const invalidTargets: ReadonlyArray<{ readonly case: string; readonly repository: string; readonly branch: string; readonly sourceBranch: string }> = [
    { case: "invalid repository", repository: "-evil/repo", branch: "gh-pages", sourceBranch: "main" },
    { case: "URL as repository", repository: "https://evil.com/a/b", branch: "gh-pages", sourceBranch: "main" },
    { case: "flag-like branch", branch: "--force", repository: "jive-sh/docs", sourceBranch: "main" },
    { case: "main branch", branch: "main", repository: "jive-sh/docs", sourceBranch: "develop" },
    { case: "sourceBranch", branch: "release", repository: "jive-sh/docs", sourceBranch: "release" },
  ];
  for (const target of invalidTargets) {
    test(`refuses ${target.case} before creating temp files or spawning git`, function* () {
      const observed: Array<ObservedSpawn> = [];
      const result = yield* runPublish({ ...defaultPublishInput(observed), ...target });
      expect(result._tag).toBe("Failure");
      expect(observed).toEqual([]);
      expect(readdirSync(tempRoot)).toEqual([]);
    });
  }

  test("production layer uses strictly git@github.com:<owner>/<repo>.git and cleans up when git fails", function* () {
    const spawned: Array<SpawnProcessInput> = [];
    const mockOs = OSPlatformImpl.mockLayer({
      *readEnv(name: string) {
        return name === "RUNNER_TEMP" ? Option.some(tempRoot) : Option.none();
      },
      *spawnProcess(input: SpawnProcessInput) {
        spawned.push(input);
        if (Option.contains(Arr.head(input.args), "write-tree")) return { exitCode: 0, stdout: "a".repeat(40), stderr: "" };
        if (Option.contains(Arr.head(input.args), "ls-remote")) {
          return { exitCode: 128, stdout: "", stderr: `Permission denied with ${FAKE_DEPLOY_KEY}` };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    const result = yield* pipe(
      Effect.result(
        effunct(function* (): EffectGen<string, string, AppGithubPagesModules.PagesBranchPublisher> {
          return yield* (yield* appGithubPagesModules.PagesBranchPublisher).publish({
            outputDir,
            files: [".nojekyll", "index.html"],
            repository: "jive-sh/docs",
            branch: "gh-pages",
            sourceBranch: "main",
            deployKey: Redacted.make(FAKE_DEPLOY_KEY),
            message: "Deploy",
          });
        })(),
      ),
      Effect.provide(pipe(PagesBranchPublisherImpl.Layer, Layer.provide(mockOs), Layer.provide(BunFileSystem.layer))),
    );
    expect(result._tag).toBe("Failure");
    if (result._tag !== "Failure") throw new Error("expected failure");
    expect(result.failure).not.toContain("FAKEPRIVATEKEYMATERIAL");
    expect(result.failure).not.toContain("BEGIN OPENSSH PRIVATE KEY");
    const maybeLsRemote = Arr.findFirst(spawned, (call) => Option.contains(Arr.head(call.args), "ls-remote"));
    expect(Option.map(maybeLsRemote, (call) => call.args)).toEqual(
      Option.some(["ls-remote", "--heads", "--", "git@github.com:jive-sh/docs.git", "refs/heads/gh-pages"]),
    );
    expect(readdirSync(tempRoot)).toEqual([]);
  });
});
