import { Array as Arr, Option, Redacted, Result } from "effect";

/**
 * GitHub's published SSH host keys (`https://api.github.com/meta` -> `ssh_keys`,
 * https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/githubs-ssh-key-fingerprints).
 * Pinning them with `StrictHostKeyChecking=yes` avoids trusting an unknown host key on first use.
 */
export const GITHUB_SSH_KNOWN_HOSTS = [
  "github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl",
  "github.com ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBEmKSENjQEezOmxkZMy7opKgwFB9nkt5YRrYMjNuG5N87uRgg6CLrbo5wAdT/y6v0mKV0U2w0WZ2YB/++Tpockg=",
  "github.com ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQCj7ndNxQowgcQnjshcLrqPEiiphnt+VTTvDP6mHBL9j1aNUkY4Ue1gvwnGLVlOhGeYrnZaMgRK6+PKCUXaDbC7qtbW8gIkhL7aGCsOr/C56SJMy/BCZfxd1nWzAOxSDPgVsmerOBYfNqltV9/hWCqBywINIR+5dIg6JTJ72pcEpEjcYgXkE2YEFXV1JHnsKgbLWNlhScqb2UmyRkQyytRLtL+38TGxkxCflmO+5Z8CSSNY7GidjMIZ7Q4zMjA2n1nGrlTDkzwDCsw+wqFPGQA179cnfGWOWRVruj16z6XyvxvjJwbz0wQZ75XK5tKSb7FNyeIEs4TT4jk+S4dhPeAUC5y+bDYirYgM4GC7uEnztnZyaVWQ7B381AK4Qdrwt51ZqExKbQpTUNn+EjqoTwvqNj4kqx5QUCI0ThS/YkOxJCXmPUWZbhjpCg56i+2aB6CmK2JGhn57K5mj0MNdBXA4/WnwH6XoPWJzK5Nyu2zB3nAZp+S5hpQs+p1vN1/wsjk=",
]
  .join("\n")
  .concat("\n");

/** Full 40-character hexadecimal Git object SHA-1. */
export const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/;

const REPOSITORY_OWNER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const REPOSITORY_NAME_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;
const SAFE_BRANCH_CHARACTERS = /^[A-Za-z0-9._/-]{1,255}$/;
const PROTECTED_BRANCHES: ReadonlySet<string> = new Set(["main", "master"]);
const PRIVATE_KEY_BLOCK_PATTERN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

/**
 * Validates `GITHUB_PAGES_REPOSITORY` as a strict GitHub `<owner>/<name>` slug before passing it to git or ssh.
 * Rejects flags, URLs, path traversal, whitespace, and shell metacharacters.
 */
export function validatePagesRepository(value: string): Result.Result<string, string> {
  const parts = value.split("/");
  const maybeParts = parts.length === 2 ? Option.all({ owner: Arr.get(parts, 0), name: Arr.get(parts, 1) }) : Option.none();
  if (Option.isNone(maybeParts)) return Result.fail(`Invalid GitHub Pages repository "${value}": expected "<owner>/<name>"`);
  const { owner, name } = maybeParts.value;
  if (
    owner === "" ||
    name === "" ||
    !REPOSITORY_OWNER_PATTERN.test(owner) ||
    !REPOSITORY_NAME_PATTERN.test(name) ||
    name.startsWith("-") ||
    name === "." ||
    name === ".." ||
    name.includes("..") ||
    name.toLowerCase().endsWith(".git")
  ) {
    return Result.fail(`Invalid GitHub Pages repository "${value}": expected a safe "<owner>/<name>"`);
  }
  return Result.succeed(value);
}

/**
 * Validates `GITHUB_PAGES_BRANCH` as a safe Git publishing branch name.
 * Rejects leading dashes, `..`, control characters, whitespace, shell metacharacters, default branches (`main`, `master`),
 * and the caller's source branch so a deploy never overwrites source code.
 */
export function validatePagesBranch(input: { readonly branch: string; readonly maybeSourceBranch: Option.Option<string> }): Result.Result<string, string> {
  const { branch, maybeSourceBranch } = input;
  if (
    !SAFE_BRANCH_CHARACTERS.test(branch) ||
    branch.startsWith("-") ||
    branch.startsWith(".") ||
    branch.startsWith("/") ||
    branch.endsWith(".") ||
    branch.endsWith("/") ||
    branch.endsWith(".lock") ||
    branch.includes("..") ||
    branch.includes("//") ||
    branch.includes("/.") ||
    branch.includes(".lock/")
  ) {
    return Result.fail(`Invalid GitHub Pages branch "${branch}": expected a safe branch name`);
  }
  if (PROTECTED_BRANCHES.has(branch.toLowerCase())) {
    return Result.fail(`Refusing to publish GitHub Pages to protected branch "${branch}"`);
  }
  if (Option.exists(maybeSourceBranch, (source) => source.toLowerCase() === branch.toLowerCase())) {
    return Result.fail(`Refusing to publish GitHub Pages to the source branch "${branch}"`);
  }
  return Result.succeed(branch);
}

/** Strict GitHub SSH remote for a validated `<owner>/<name>` repository. */
export function githubSshRemote(repository: string): Result.Result<string, string> {
  return Result.map(validatePagesRepository(repository), (validated) => `git@github.com:${validated}.git`);
}

/** POSIX single-quoting for paths passed inside `GIT_SSH_COMMAND`. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Non-interactive SSH command pinned to the single ephemeral deploy key and GitHub's official host keys. */
export function buildGitSshCommand(input: { readonly keyFile: string; readonly knownHostsFile: string }): string {
  return `ssh -i ${shellQuote(input.keyFile)} -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=${shellQuote(input.knownHostsFile)}`;
}

/**
 * Removes private key blocks, full secret values, and non-trivial lines of each secret from text before it can reach
 * logs or thrown errors.
 */
export function redactSecrets(text: string, secrets: ReadonlyArray<Redacted.Redacted<string>>): string {
  let scrubbed = text.replace(PRIVATE_KEY_BLOCK_PATTERN, "[REDACTED]");
  for (const secret of secrets) {
    const raw = Redacted.value(secret);
    if (raw.length > 0) scrubbed = scrubbed.replaceAll(raw, "[REDACTED]");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.length >= 12) scrubbed = scrubbed.replaceAll(trimmed, "[REDACTED]");
    }
  }
  return scrubbed;
}
