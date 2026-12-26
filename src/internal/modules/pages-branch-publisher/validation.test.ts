import { describe, expect, test } from "bun:test";
import { Option, Redacted, Result } from "effect";
import {
  GITHUB_SSH_KNOWN_HOSTS,
  buildGitSshCommand,
  githubSshRemote,
  redactSecrets,
  shellQuote,
  validatePagesBranch,
  validatePagesRepository,
} from "./validation";

describe("validatePagesRepository", () => {
  test.each([{ repository: "jive-sh/docs" }, { repository: "acme/my.site_1-2" }, { repository: "a/b" }, { repository: "Jive-Sh/Jive-Sh.github.io" }])(
    "accepts valid repository $repository",
    ({ repository }) => {
      expect(validatePagesRepository(repository)).toEqual(Result.succeed(repository));
      expect(githubSshRemote(repository)).toEqual(Result.succeed(`git@github.com:${repository}.git`));
    },
  );

  test.each([
    { case: "empty string", repository: "" },
    { case: "missing slash", repository: "docs" },
    { case: "extra slash", repository: "jive-sh/docs/extra" },
    { case: "leading dash owner", repository: "-jive-sh/docs" },
    { case: "trailing dash owner", repository: "jive-sh-/docs" },
    { case: "leading dash repo", repository: "jive-sh/-docs" },
    { case: "dot repo", repository: "jive-sh/." },
    { case: "dotdot repo", repository: "jive-sh/.." },
    { case: "path traversal in repo", repository: "jive-sh/docs..evil" },
    { case: ".git suffix", repository: "jive-sh/docs.git" },
    { case: "HTTPS URL", repository: "https://github.com/jive-sh/docs" },
    { case: "SSH URL", repository: "git@evil.com:jive-sh/docs.git" },
    { case: "shell metacharacters", repository: "jive-sh/docs;id" },
    { case: "whitespace", repository: "jive-sh/docs site" },
    { case: "control character", repository: "jive-sh/docs\n" },
  ])("rejects $case ($repository)", ({ repository }) => {
    expect(Result.isFailure(validatePagesRepository(repository))).toBe(true);
    expect(Result.isFailure(githubSshRemote(repository))).toBe(true);
  });
});

describe("validatePagesBranch", () => {
  test.each([{ branch: "gh-pages" }, { branch: "pages/production" }, { branch: "site_publish.v2" }])("accepts safe publishing branch $branch", ({ branch }) => {
    expect(validatePagesBranch({ branch, maybeSourceBranch: Option.some("main") })).toEqual(Result.succeed(branch));
  });

  test.each([
    { case: "empty branch", branch: "", source: "main" },
    { case: "leading dash flag", branch: "-f", source: "main" },
    { case: "leading double dash flag", branch: "--delete", source: "main" },
    { case: "leading dot", branch: ".gh-pages", source: "main" },
    { case: "leading slash", branch: "/gh-pages", source: "main" },
    { case: "trailing dot", branch: "gh-pages.", source: "main" },
    { case: "trailing slash", branch: "gh-pages/", source: "main" },
    { case: "trailing .lock", branch: "gh-pages.lock", source: "main" },
    { case: "double dots", branch: "gh..pages", source: "main" },
    { case: "double slashes", branch: "gh//pages", source: "main" },
    { case: "hidden path segment", branch: "gh/.pages", source: "main" },
    { case: "whitespace", branch: "gh pages", source: "main" },
    { case: "shell metacharacters", branch: "gh-pages;whoami", source: "main" },
    { case: "control character", branch: "gh-pages\x00", source: "main" },
    {
      case: "colon refspec injection",
      branch: "gh-pages:main",
      source: "main",
    },
    { case: "main branch", branch: "main", source: "develop" },
    { case: "MAIN uppercase", branch: "MAIN", source: "develop" },
    { case: "master branch", branch: "master", source: "develop" },
    { case: "caller sourceBranch", branch: "release", source: "release" },
  ])("rejects $case ($branch)", ({ branch, source }) => {
    expect(Result.isFailure(validatePagesBranch({ branch, maybeSourceBranch: Option.some(source) }))).toBe(true);
  });
});

describe("SSH command and secret redaction", () => {
  test("quotes paths containing spaces and single quotes and pins GitHub known_hosts", () => {
    expect(shellQuote("/var/tmp/my 'dir'/deploy_key")).toBe("'/var/tmp/my '\\''dir'\\''/deploy_key'");
    const command = buildGitSshCommand({
      keyFile: "/var/tmp/Jive Observability/deploy_key",
      knownHostsFile: "/var/tmp/Jive Observability/known_hosts",
    });
    expect(command).toBe(
      "ssh -i '/var/tmp/Jive Observability/deploy_key' -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile='/var/tmp/Jive Observability/known_hosts'",
    );
    expect(GITHUB_SSH_KNOWN_HOSTS).toContain("github.com ssh-ed25519 ");
    expect(GITHUB_SSH_KNOWN_HOSTS).toContain("github.com ecdsa-sha2-nistp256 ");
    expect(GITHUB_SSH_KNOWN_HOSTS).toContain("github.com ssh-rsa ");
  });

  test("scrubs private key blocks and individual key lines without corrupting non-secret diagnostics", () => {
    const key = [
      "-----BEGIN OPENSSH PRIVATE KEY-----",
      "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW",
      "QyNTUxOQAAACBSECRETKEYLINE1234567890ABCDEFGHIJ",
      "-----END OPENSSH PRIVATE KEY-----",
    ].join("\n");
    const secret = Redacted.make(key);
    const leaked = `fatal: remote rejected (${key}) and partial QyNTUxOQAAACBSECRETKEYLINE1234567890ABCDEFGHIJ`;
    const scrubbed = redactSecrets(leaked, [secret]);
    expect(scrubbed).not.toContain("BEGIN OPENSSH PRIVATE KEY");
    expect(scrubbed).not.toContain("SECRETKEYLINE");
    expect(scrubbed).not.toContain("b3BlbnNzaC1rZXktdjE");
    expect(scrubbed).toContain("fatal: remote rejected");
  });
});
