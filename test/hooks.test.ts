import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Array as Arr, Effect, Option, Record, Schema, pipe } from "effect";
import { encodeTemplate, renderTemplate, type TemplateFile } from "jive-abstract-abstraction";
import { BuildPlan, DeployPlan, PACKAGE_SCHEMA_FILE, UnifiedDeployPlan, currentEnvironment, renderPackageSchema } from "jive-abstract-library";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import rootPackageJson from "../package.json";
import { JivePackageConfig, PackageJsonSchema, crossFieldErrors } from "../src";
import { gitBlobSha } from "../src/internal/common/git-blob";
import { emptySite, fakeJiveOnPath, type FakeJiveOnPath } from "./fake-jive-on-path";

/**
 * The hooks as the pipeline runs them: `bun run <hook>` in the fixture site (test/fixture), whose scripts run this
 * abstract's CLI from source. `deploy` runs the whole way against a `jive` on PATH that stands in for the organization's
 * server and its connector (test/fake-jive.ts), recording what the deploy asks it; only a consumer's pipeline reaches a
 * real one. `audit` runs in a package `create` wrote, since it checks a whole package, installed
 * dependencies included.
 */

// Each audit starts a type check, a test run and the linter, which together outlast Bun's default 5 seconds.
setDefaultTimeout(60_000);

const fixture = resolve(import.meta.dir, "fixture");
const dist = join(fixture, "dist");
const cli = resolve(import.meta.dir, "../src/entrypoints/jive-app-github-pages.ts");
const checkout = resolve(import.meta.dir, "..");
/** Outside this repository, whose .gitignore and node_modules folder would hide a package in it from the linter. */
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "github-pages-hooks-")));
const created = join(scratch, "docs");

const context = {
  provider: "Github",
  repository: { owner: "jive-sh", name: "github-pages-fixture" },
  sourceBranch: "main",
  sourceCommitSha: "1a2b3c4d5e6f708192a3b4c5d6e7f80912345678",
  event: { type: "COMMIT" },
};

async function run(command: ReadonlyArray<string>, input: { readonly cwd: string; readonly env: Record<string, string> }) {
  const baseEnv = pipe(
    currentEnvironment(),
    Record.remove("JIVE_BUILD_TARGET"),
    Record.remove("JIVE_DELEGATED_AUDIT"),
    Record.remove("JIVE_AUDIT_FULL"),
    Record.remove("JIVE_AUDIT_BASE"),
  );
  // Async spawn, never spawnSync, as the effect skill's testing rules ask.
  const proc = Bun.spawn([...command], { cwd: input.cwd, env: { ...baseEnv, ...input.env }, stdout: "pipe", stderr: "pipe" });
  const [exitCode, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { exitCode, stdout, stderr };
}

const hook = (name: string, env: Record<string, string> = {}) => run(["bun", "run", name], { cwd: fixture, env });

afterAll(() => {
  rmSync(dist, { recursive: true, force: true });
  rmSync(scratch, { recursive: true, force: true });
});

describe("hooks", () => {
  test("build-plan prints a valid BuildPlan, and only that, on stdout", async () => {
    const { exitCode, stdout } = await hook("jive:cicd:build:plan");
    expect(exitCode).toBe(0);
    const plan = Schema.decodeUnknownSync(Schema.fromJsonString(BuildPlan), { onExcessProperty: "error" })(stdout);
    expect(plan).toEqual({
      tasks: [{ id: "base", runsOn: "ubuntu-latest", requiredSecrets: [] }],
      ordering: "parallel",
    });
  });

  test("get-config fails cleanly on a migrated package without jive.cicd", async () => {
    const { exitCode, stdout, stderr } = await run(["bun", cli, "cicd", "get-config"], { cwd: fixture, env: {} });
    expect(exitCode).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("jive.cicd is missing from package.json");
  });

  test("build runs the build script, writes package.schema.json, and adds .nojekyll, without a CNAME when domain is null", async () => {
    rmSync(dist, { recursive: true, force: true });
    rmSync(join(fixture, PACKAGE_SCHEMA_FILE), { force: true });
    const { exitCode, stderr } = await hook("jive:cicd:build");
    expect({ exitCode, stderr: exitCode === 0 ? "" : stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(existsSync(join(dist, "index.html"))).toBe(true);
    expect(readFileSync(join(dist, ".nojekyll"), "utf8")).toBe("");
    expect(existsSync(join(dist, "CNAME"))).toBe(false);
    expect(readFileSync(join(fixture, PACKAGE_SCHEMA_FILE), "utf8")).toBe(renderPackageSchema(PackageJsonSchema));
  });

  test.each([
    { name: "COMMIT on main", event: { type: "COMMIT" } },
    { name: "DIRECT_WORKFLOW_RUN on main", event: { type: "DIRECT_WORKFLOW_RUN" } },
  ])("unified deploy-plan plans a Production deploy on $name when JIVE_DEPLOY_ENVIRONMENT is unset", async ({ event }) => {
    const { exitCode, stdout } = await run(["env", "-u", "JIVE_DEPLOY_ENVIRONMENT", "bun", "run", "jive:cicd:deploy:plan"], {
      cwd: fixture,
      env: { JIVE_PIPELINE_CONTEXT: JSON.stringify({ ...context, event }) },
    });
    expect(exitCode).toBe(0);
    const plan = Schema.decodeUnknownSync(Schema.fromJsonString(UnifiedDeployPlan), { onExcessProperty: "error" })(stdout);
    expect(plan).toEqual({
      tasks: [
        {
          name: "Deploy to Production",
          environment: "Production",
          url: "https://jive-sh.github.io/github-pages-fixture/",
          runsOn: "ubuntu-latest",
          requiredSecrets: [],
        },
      ],
      ordering: "sequential",
    });
  });

  test.each([
    { name: "PULL_REQUEST", override: { sourceBranch: "feat/pages", event: { type: "PULL_REQUEST", id: "12", destinationBranch: "main" } } },
    { name: "COMMIT on non-main branch", override: { sourceBranch: "verify/build-plan-aot", event: { type: "COMMIT" } } },
  ])("unified deploy-plan returns empty tasks on $name", async ({ override }) => {
    const { exitCode, stdout } = await run(["env", "-u", "JIVE_DEPLOY_ENVIRONMENT", "bun", "run", "jive:cicd:deploy:plan"], {
      cwd: fixture,
      env: { JIVE_PIPELINE_CONTEXT: JSON.stringify({ ...context, ...override }) },
    });
    expect(exitCode).toBe(0);
    const plan = Schema.decodeUnknownSync(Schema.fromJsonString(UnifiedDeployPlan), { onExcessProperty: "error" })(stdout);
    expect(plan).toEqual({ tasks: [], ordering: "sequential" });
  });

  test("legacy deploy-plan plans a deploy to the github.io URL when JIVE_DEPLOY_ENVIRONMENT is set", async () => {
    const { exitCode, stdout } = await hook("jive:cicd:deploy:plan", { JIVE_DEPLOY_ENVIRONMENT: "Production", JIVE_PIPELINE_CONTEXT: JSON.stringify(context) });
    expect(exitCode).toBe(0);
    const plan = Schema.decodeUnknownSync(Schema.fromJsonString(DeployPlan), { onExcessProperty: "error" })(stdout);
    expect(plan).toEqual({ deploy: true, url: "https://jive-sh.github.io/github-pages-fixture/" });
  });

  test("legacy deploy-plan refuses an environment the package does not deploy", async () => {
    const { exitCode, stdout, stderr } = await hook("jive:cicd:deploy:plan", {
      JIVE_DEPLOY_ENVIRONMENT: "Staging",
      JIVE_PIPELINE_CONTEXT: JSON.stringify(context),
    });
    expect(exitCode).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain('"Staging" is not the environment this package deploys its site to');
  });

  test("legacy jive.cicd package still supports get-config and per-environment deploy-plan", async () => {
    const legacyDir = join(scratch, "legacy-site");
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(
      join(legacyDir, "package.json"),
      JSON.stringify(
        {
          $schema: "./package.schema.json",
          name: "legacy-github-pages-fixture",
          version: "0.1.0",
          license: "MIT",
          type: "module",
          scripts: {
            "jive:cicd:get-config": `bun ${cli} cicd get-config`,
            "jive:cicd:build": `bun ${cli} cicd build`,
            "jive:cicd:audit": `bun ${cli} cicd audit`,
            "jive:cicd:deploy:plan": `bun ${cli} cicd deploy-plan`,
            "jive:cicd:upload-artifacts": `bun ${cli} cicd upload-artifacts`,
            "jive:cicd:deploy": `bun ${cli} cicd deploy`,
            build: "bun build ./src/index.html --outdir dist",
          },
          jive: {
            cicd: {
              deploy: { verb: "Deploy to", branches: { main: ["Production"] }, previews: false, sequentially: true },
              runsOnPullRequests: true,
              runsOn: "ubuntu-latest",
              requiredSecrets: [],
            },
            "app-github-pages": { domain: JSON.parse("null") },
          },
        },
        JSON.parse("null"),
        2,
      ),
    );
    const configResult = await run(["bun", cli, "cicd", "get-config"], { cwd: legacyDir, env: {} });
    expect(configResult.exitCode).toBe(0);
    const config = Schema.decodeUnknownSync(Schema.fromJsonString(JivePackageConfig))(configResult.stdout);
    expect(config["app-github-pages"]).toEqual({ domain: Option.none() });
    expect(Option.fromUndefinedOr(config.cicd.requiredSecrets)).toEqual(Option.some([]));
    expect(configResult.stdout).toContain('"domain":null');

    const legacyPlan = await run(["bun", cli, "cicd", "deploy-plan"], {
      cwd: legacyDir,
      env: { JIVE_DEPLOY_ENVIRONMENT: "Production", JIVE_PIPELINE_CONTEXT: JSON.stringify(context) },
    });
    expect(legacyPlan.exitCode).toBe(0);
    expect(legacyPlan.stdout).toBe('{"deploy":true,"url":"https://jive-sh.github.io/github-pages-fixture/"}\n');
  });

  test("upload-artifacts does nothing and succeeds", async () => {
    expect((await hook("jive:cicd:upload-artifacts", { JIVE_PIPELINE_CONTEXT: JSON.stringify(context) })).exitCode).toBe(0);
  });

  const deployEnv = { JIVE_DEPLOY_ENVIRONMENT: "Production", JIVE_PIPELINE_CONTEXT: JSON.stringify(context) };
  const NOT_SET = "ACTIONS_ID_TOKEN_REQUEST_URL and ACTIONS_ID_TOKEN_REQUEST_TOKEN are not set";

  test.each([
    { url: "", token: "" },
    { url: "https://token.example/request", token: "" },
    { url: "", token: "request-token" },
  ])("deploy refuses to run outside a job that may ask GitHub for its ID token (url '$url', token '$token')", async ({ url, token }) => {
    const { exitCode, stderr } = await hook("jive:cicd:deploy", { ACTIONS_ID_TOKEN_REQUEST_URL: url, ACTIONS_ID_TOKEN_REQUEST_TOKEN: token, ...deployEnv });
    expect(exitCode).toBe(1);
    expect(stderr).toContain(NOT_SET);
  });

  test("deploy refuses to run when GitHub set neither variable", async () => {
    const { exitCode, stderr } = await run(
      ["env", "-u", "ACTIONS_ID_TOKEN_REQUEST_URL", "-u", "ACTIONS_ID_TOKEN_REQUEST_TOKEN", "bun", "run", "jive:cicd:deploy"],
      { cwd: fixture, env: deployEnv },
    );
    expect(exitCode).toBe(1);
    expect(stderr).toContain(NOT_SET);
  });

  describe("deploy, through a jive on PATH that stands in for the organization", () => {
    const identity = { ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.example/request", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token" };
    let fake: FakeJiveOnPath;
    beforeEach(() => {
      fake = fakeJiveOnPath();
    });
    afterEach(() => fake.remove());
    const deploy = () => {
      // Only the fake may answer: a real jive here would act on a real organization.
      const maybeFirstJive = Option.fromNullOr(Bun.which("jive", { PATH: Option.getOrElse(Record.get(fake.env, "PATH"), () => "") }));
      if (!Option.contains(maybeFirstJive, join(fake.folder, "jive"))) throw new Error("a jive other than the fake is first on PATH");
      return hook("jive:cicd:deploy", { ...identity, ...deployEnv, ...fake.env });
    };
    /** The built site as the host names it: each file's path from dist and its git blob. */
    const builtBlobs = () =>
      readdirSync(dist, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => relative(dist, join(entry.parentPath, entry.name)))
        .sort()
        .map((path) => ({ path, sha: gitBlobSha(readFileSync(join(dist, path))) }));
    const actions = () => fake.read().calls.map(({ args }) => args.slice(0, 5).join(" "));

    test("publishes the whole built site through jive org <owner> on static-site-host.site, and never prints the request token", async () => {
      const { exitCode, stdout, stderr } = await deploy();
      expect({ exitCode, stderr: exitCode === 0 ? "" : stderr }).toEqual({ exitCode: 0, stderr: "" });
      const site = "org jive-sh on static-site-host.site";
      expect(actions()).toEqual([`${site} publishedFiles`, `${site} stageFiles`, `${site} publish`, `${site} publication`]);
      const inputOf = (index: number) => Option.getOrThrow(Arr.get(fake.read().calls, index)).input;
      expect(inputOf(1)).toMatchObject({ id: "jive-sh/github-pages-fixture" });
      expect(inputOf(2)).toEqual({
        id: "jive-sh/github-pages-fixture",
        files: builtBlobs(),
        message: `Deploy jive-sh/github-pages-fixture@${context.sourceCommitSha} to Production`,
        expectedHeadSha: JSON.parse("null"),
      });
      expect(fake.read().files).toEqual(builtBlobs());
      expect(stdout + stderr).not.toContain("request-token");
    });

    test("a second deploy of the same site stages nothing, and publishes on the head it read", async () => {
      expect((await deploy()).exitCode).toBe(0);
      const head = Option.getOrThrow(fake.read().headSha);
      fake.write({ ...fake.read(), calls: [] });
      expect((await deploy()).exitCode).toBe(0);
      expect(actions().map((action) => action.split(" ").slice(-1).join(""))).toEqual(["publishedFiles", "publish", "publication"]);
      expect(Option.getOrThrow(Arr.get(fake.read().calls, 1)).input).toMatchObject({ expectedHeadSha: head });
    });

    test("a refusal of the organization's is the deploy's failure, quoted, and nothing more is asked", async () => {
      fake.write({ ...emptySite, refusals: { publishedFiles: 'Error: repository:1000 has no grant of "publish" on the site "jive-sh/github-pages-fixture"' } });
      const { exitCode, stderr } = await deploy();
      expect(exitCode).toBe(1);
      expect(stderr).toContain('jive org jive-sh on static-site-host.site publishedFiles exited with code 1: Error: repository:1000 has no grant of "publish"');
      expect(actions()).toEqual(["org jive-sh on static-site-host.site publishedFiles"]);
    });

    test("a failed GitHub Pages build fails the deploy with GitHub's reason", async () => {
      fake.write({ ...emptySite, publications: [{ status: "building" }, { status: "failed", reason: "Page build failed." }] });
      const { exitCode, stderr } = await deploy();
      expect(exitCode).toBe(1);
      expect(stderr).toContain("Page build failed.");
    }, 30_000);

    test("deploy with custom domain reconciles DNS CNAME to <owner>.github.io; second deploy is idempotent; DNS refusal fails non-zero", async () => {
      const fixturePkgPath = join(fixture, "package.json");
      const originalPkg = readFileSync(fixturePkgPath, "utf8");
      const parsed: Record<string, unknown> = JSON.parse(originalPkg);
      writeFileSync(fixturePkgPath, `${JSON.stringify({ ...parsed, jive: { "app-github-pages": { domain: "docs.jive.sh" } } }, JSON.parse("null"), 2)}\n`);
      try {
        const rebuilt = await hook("jive:cicd:build");
        expect({ exitCode: rebuilt.exitCode, stderr: rebuilt.exitCode === 0 ? "" : rebuilt.stderr }).toEqual({ exitCode: 0, stderr: "" });
        const site = "org jive-sh on static-site-host.site";

        const initialRecordSet = {
          id: "jive.sh/docs/cname",
          zone: "jive.sh",
          name: "docs",
          type: "CNAME",
          values: ["jive-sh-docs.pages.dev"],
          ttlSeconds: Option.none(),
        };
        fake.write({
          ...emptySite,
          zones: [{ id: "jive.sh", name: "jive.sh", nameServers: ["ns1.cloudflare.com"] }],
          recordSets: [initialRecordSet],
          refusals: { "domain-host.zone:get:docs.jive.sh": 'Error: repository:1444982662 has no grant of "read" on the zone "docs.jive.sh"' },
        });
        const firstProd = await deploy();
        expect({ exitCode: firstProd.exitCode, stderr: firstProd.exitCode === 0 ? "" : firstProd.stderr }).toEqual({ exitCode: 0, stderr: "" });
        expect(actions()).toEqual([
          `${site} publishedFiles`,
          `${site} stageFiles`,
          `${site} publish`,
          `${site} publication`,
          "org jive-sh on domain-host.zone get",
          "org jive-sh on domain-host.zone get",
          "org jive-sh on domain-host.recordSet get",
          "org jive-sh on domain-host.recordSet update",
        ]);
        expect(fake.read().recordSets).toEqual([
          { id: "jive.sh/docs/cname", zone: "jive.sh", name: "docs", type: "CNAME", values: ["jive-sh.github.io"], ttlSeconds: Option.none() },
        ]);

        // Second deploy is idempotent: stages nothing and skips domain-host writes.
        fake.write({ ...fake.read(), calls: [] });
        const secondProd = await deploy();
        expect({ exitCode: secondProd.exitCode, stderr: secondProd.exitCode === 0 ? "" : secondProd.stderr }).toEqual({ exitCode: 0, stderr: "" });
        expect(actions()).toEqual([
          `${site} publishedFiles`,
          `${site} publish`,
          `${site} publication`,
          "org jive-sh on domain-host.zone get",
          "org jive-sh on domain-host.zone get",
          "org jive-sh on domain-host.recordSet get",
        ]);

        // Refusal on domain-host.recordSet create fails CI hard (exitCode 1).
        fake.write({
          ...emptySite,
          zones: [{ id: "jive.sh", name: "jive.sh", nameServers: ["ns1.cloudflare.com"] }],
          refusals: { "domain-host.recordSet:create": 'Error: repository:1444982662 has no grant of "write" on the recordSet "jive.sh/docs/cname"' },
        });
        const refusedDns = await deploy();
        expect(refusedDns.exitCode).toBe(1);
        expect(refusedDns.stderr).toContain('domain-host.recordSet create requires the "write" permission on "jive.sh/docs/cname"');
      } finally {
        writeFileSync(fixturePkgPath, originalPkg);
        rmSync(join(dist, "CNAME"), { force: true });
      }
    });
  });
});

describe("create", () => {
  test.each([
    { name: "no directory", args: [] },
    { name: "two directories", args: [created, "other"] },
  ])("prints its usage, writes nothing and exits 2 when given $name", async ({ args }) => {
    const { exitCode, stderr } = await run(["bun", cli, "create", ...args, "--skip-install"], { cwd: fixture, env: {} });
    expect(exitCode).toBe(2);
    expect(stderr).toContain("usage: jive-app-github-pages create <directory>");
    expect(existsSync(created)).toBe(false);
  });

  test("writes a package whose own build hook builds its site", async () => {
    const { exitCode, stderr } = await run(["bun", cli, "create", created, "--name", "@acme/docs", "--domain", "docs.example.com", "--skip-install"], {
      cwd: fixture,
      env: {},
    });
    expect({ exitCode, stderr: exitCode === 0 ? "" : stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(readdirSync(created).sort()).toEqual([
      ".github",
      ".gitignore",
      "README.md",
      "package.json",
      "package.schema.json",
      "renovate.json",
      "src",
      "tsconfig.json",
    ]);
    expect(readFileSync(join(created, PACKAGE_SCHEMA_FILE), "utf8")).toBe(renderPackageSchema(PackageJsonSchema));

    // Its hooks name the installed CLI; run this checkout's instead, as an install of this version would.
    const packageJson = Schema.decodeUnknownSync(Schema.fromJsonString(PackageJsonSchema))(readFileSync(join(created, "package.json"), "utf8"));
    expect(packageJson.name).toBe("@acme/docs");
    expect(packageJson.jive["app-github-pages"].domain).toEqual(Option.some("docs.example.com"));
    const build = await run(["bun", cli, "cicd", "build"], { cwd: created, env: {} });
    expect({ exitCode: build.exitCode, stderr: build.exitCode === 0 ? "" : build.stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(readFileSync(join(created, "dist", "CNAME"), "utf8")).toBe("docs.example.com\n");
  });

  test("refuses a directory that is not empty", async () => {
    const { exitCode, stderr } = await run(["bun", cli, "create", created, "--skip-install"], { cwd: fixture, env: {} });
    expect(exitCode).toBe(1);
    expect(stderr).toContain("is not empty");
  });
});

describe("audit, in the package create wrote", () => {
  const audit = (args: ReadonlyArray<string> = [], env: Record<string, string> = {}) => run(["bun", cli, "cicd", "audit", ...args], { cwd: created, env });

  beforeAll(async () => {
    // What `bun install` and a clone give it. This checkout stands in for the installed abstract, and Bun's types are linked
    // from wherever this checkout has them, with the packages beside them that they need.
    const installed = join(Bun.resolveSync("@types/bun/package.json", checkout), "../../..");
    mkdirSync(join(created, "node_modules"));
    const abstract = "jive-abstract-app-github-pages";
    symlinkSync(checkout, join(created, "node_modules", abstract));
    // A workspace's node_modules has a link to this checkout already.
    for (const name of readdirSync(installed).filter((each) => each !== abstract)) symlinkSync(join(installed, name), join(created, "node_modules", name));
    expect((await run(["git", "init", "--quiet", "."], { cwd: created, env: {} })).exitCode).toBe(0);
  });

  test("passes it as created, with no code of its own to check", async () => {
    const { exitCode, stderr } = await audit();
    expect({ exitCode, stderr: exitCode === 0 ? "" : stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(stderr).toContain("Nothing to type-check");
    expect(stderr).toContain("dist is ready to publish");
  });

  test("passes it with a first script and a first test, which it type-checks and runs", async () => {
    writeFileSync(join(created, "src", "title.ts"), "export const setTitle = (title: string): void => {\n  document.title = title;\n};\n");
    writeFileSync(
      join(created, "src", "title.test.ts"),
      'import { expect, test } from "bun:test";\nimport { setTitle } from "./title";\n\ntest("is a function", () => {\n  expect(typeof setTitle).toBe("function");\n});\n',
    );
    const { exitCode, stderr } = await audit();
    expect({ exitCode, stderr: exitCode === 0 ? "" : stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(stderr).toContain("--noEmit -p tsconfig.json");
    expect(stderr).toContain("\n 1 pass\n 0 fail\n");
  });

  test("supports --all forwarding and handles JIVE_BUILD_TARGET (base, platform, and unknown targets)", async () => {
    const fullAudit = await audit(["--all"]);
    expect({ exitCode: fullAudit.exitCode, stderr: fullAudit.exitCode === 0 ? "" : fullAudit.stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(fullAudit.stderr).toContain("JIVE_AUDIT_FULL is set");
    expect(fullAudit.stderr).toContain("dist is ready to publish");

    const baseTarget = await audit([], { JIVE_BUILD_TARGET: "base" });
    expect({ exitCode: baseTarget.exitCode, stderr: baseTarget.exitCode === 0 ? "" : baseTarget.stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(baseTarget.stderr).toContain("dist is ready to publish");

    const platformTarget = await audit([], { JIVE_BUILD_TARGET: "linux-x64" });
    expect(platformTarget.exitCode).toBe(1);
    expect(platformTarget.stderr).toContain("dist/linux-x64/package.json");
    expect(platformTarget.stderr).not.toContain("dist is ready to publish");

    const unknownTarget = await audit([], { JIVE_BUILD_TARGET: "bogus" });
    expect(unknownTarget.exitCode).toBe(1);
    expect(unknownTarget.stderr).toContain('Unknown JIVE_BUILD_TARGET "bogus"');
  });

  test("fails on a null in the site's code, naming its file and line", async () => {
    const source = join(created, "src", "banner.ts");
    writeFileSync(source, "/** The banner. */\nexport const banner = null;\n");
    const { exitCode, stdout, stderr } = await audit();
    rmSync(source);
    expect(exitCode).toBe(1);
    expect(stdout + stderr).toContain("null is banned");
    expect(stdout + stderr).toContain("src/banner.ts:2:23");
  });

  test("fails when package.schema.json is missing, stale, or package.json has missing/wrong $schema", async () => {
    const schemaPath = join(created, PACKAGE_SCHEMA_FILE);
    const originalSchema = readFileSync(schemaPath, "utf8");
    const packageJsonPath = join(created, "package.json");
    const originalPackageJson = readFileSync(packageJsonPath, "utf8");

    try {
      rmSync(schemaPath);
      const missing = await audit();
      expect(missing.exitCode).toBe(1);
      expect(missing.stderr).toContain("package.schema.json is missing");

      writeFileSync(schemaPath, "{}\n");
      const stale = await audit();
      expect(stale.exitCode).toBe(1);
      expect(stale.stderr).toContain("package.schema.json is out of date");

      writeFileSync(schemaPath, originalSchema);
      const parsed: Record<string, unknown> = JSON.parse(originalPackageJson);
      writeFileSync(packageJsonPath, `${JSON.stringify({ ...parsed, $schema: "./wrong.schema.json" }, JSON.parse("null"), 2)}\n`);
      const wrongRef = await audit();
      expect(wrongRef.exitCode).toBe(1);
      expect(wrongRef.stderr).toContain('must declare "$schema": "./package.schema.json"');

      const withoutSchema = Record.remove(parsed, "$schema");
      writeFileSync(packageJsonPath, `${JSON.stringify(withoutSchema, JSON.parse("null"), 2)}\n`);
      const missingRef = await audit();
      expect(missingRef.exitCode).toBe(1);
      expect(missingRef.stderr).toContain('must declare "$schema": "./package.schema.json"');

      // Unknown/removed keys under jive.app-github-pages (buildScript, outputDir, previews) must fail both build and audit.
      const RawPackageWithJive = Schema.Struct({
        jive: Schema.Struct({
          "app-github-pages": Schema.Record(Schema.String, Schema.Unknown),
        }),
      });
      const rawDecoded = Schema.decodeUnknownSync(Schema.fromJsonString(RawPackageWithJive))(originalPackageJson);
      const rawJive = rawDecoded.jive;
      const rawSite = rawDecoded.jive["app-github-pages"];
      for (const [key, extra] of Object.entries({ previews: true, buildScript: "build", outputDir: "dist" })) {
        writeFileSync(
          packageJsonPath,
          `${JSON.stringify(
            {
              ...parsed,
              jive: {
                ...rawJive,
                "app-github-pages": { ...rawSite, [key]: extra },
              },
            },
            JSON.parse("null"),
            2,
          )}\n`,
        );
        const buildRejected = await run(["bun", cli, "cicd", "build"], { cwd: created, env: {} });
        expect(buildRejected.exitCode).toBe(1);
        expect(buildRejected.stderr).toContain(key);
        const auditRejected = await audit();
        expect(auditRejected.exitCode).toBe(1);
        expect(auditRejected.stderr).toContain(key);
      }

      writeFileSync(
        packageJsonPath,
        `${JSON.stringify(
          {
            ...parsed,
            jive: {
              cicd: {
                deploy: { verb: "Deploy to", branches: { main: ["Production"] }, previews: true, sequentially: true },
                runsOnPullRequests: true,
                runsOn: "ubuntu-latest",
                requiredSecrets: [],
              },
              "app-github-pages": rawSite,
            },
          },
          JSON.parse("null"),
          2,
        )}\n`,
      );
      const buildCicdPreview = await run(["bun", cli, "cicd", "build"], { cwd: created, env: {} });
      expect(buildCicdPreview.exitCode).toBe(1);
      expect(buildCicdPreview.stderr).toContain("previews");
      const auditCicdPreview = await audit();
      expect(auditCicdPreview.exitCode).toBe(1);
      expect(auditCicdPreview.stderr).toContain("previews");
    } finally {
      writeFileSync(packageJsonPath, originalPackageJson);
      writeFileSync(schemaPath, originalSchema);
    }
  });

  test("fails on a built site that lost .nojekyll and names another domain", async () => {
    rmSync(join(created, "dist", ".nojekyll"));
    writeFileSync(join(created, "dist", "CNAME"), "stale.example.com\n");
    const { exitCode, stderr } = await audit();
    expect(exitCode).toBe(1);
    expect(stderr).toContain("dist/.nojekyll is missing");
    expect(stderr).toContain('dist/CNAME names "stale.example.com", not jive.app-github-pages.domain "docs.example.com"');
  });
});

describe("src/template", () => {
  const templateDir = resolve(checkout, "src/template");
  const renderedDir = join(scratch, "rendered-template");

  const readTemplateTree = (directory: string): ReadonlyArray<TemplateFile> =>
    readdirSync(directory, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => relative(directory, join(entry.parentPath, entry.name)).split(sep).join("/"))
      .filter((path) => !path.split("/").includes("node_modules"))
      .sort()
      .map((path) => ({ path, contents: readFileSync(join(directory, path), "utf8") }));

  test("sample package decodes cleanly against PackageJsonSchema with no cross-field errors", () => {
    const templatePkg = readFileSync(join(templateDir, "package.json"), "utf8");
    const decoded = Schema.decodeUnknownSync(Schema.fromJsonString(PackageJsonSchema))(templatePkg);
    expect(decoded.name).toBe("example-app-github-pages");
    expect(decoded.jive.cicd).toEqual(Option.none());
    expect(decoded.jive["app-github-pages"]).toEqual({ domain: Option.none() });
    expect(crossFieldErrors(decoded)).toEqual([]);
  });

  test("encodes with jive.abstract.replacements, renders cleanly, and passes build, plan, and audit", async () => {
    const encoded = encodeTemplate({
      files: readTemplateTree(templateDir),
      replacements: rootPackageJson.jive.abstract.replacements,
    });
    expect(encoded.literalsNeverFound).toEqual([]);
    expect(encoded.files.map((file) => file.path)).toEqual([
      ".github/workflows/pipeline.yml.ejs",
      ".gitignore.ejs",
      "README.md.ejs",
      "package.json.ejs",
      "renovate.json.ejs",
      "src/index.html.ejs",
      "tsconfig.json.ejs",
    ]);
    for (const filePath of ["package.json.ejs", "src/index.html.ejs", "README.md.ejs"]) {
      const maybeEncoded = Arr.findFirst(encoded.files, (file) => file.path === filePath);
      expect(Option.getOrThrow(maybeEncoded).contents).toContain("<%= packageName %>");
    }

    const rendered = await Effect.runPromise(
      renderTemplate({
        files: encoded.files,
        inputs: { packageName: "@acme/rendered-docs" },
      }),
    );
    mkdirSync(renderedDir, { recursive: true });
    for (const file of rendered) {
      const destination = join(renderedDir, file.path);
      mkdirSync(dirname(destination), { recursive: true });
      writeFileSync(destination, file.contents);
    }

    const renderedPkg = readFileSync(join(renderedDir, "package.json"), "utf8");
    const decoded = Schema.decodeUnknownSync(Schema.fromJsonString(PackageJsonSchema))(renderedPkg);
    expect(decoded.name).toBe("@acme/rendered-docs");
    expect(decoded.jive["app-github-pages"]).toEqual({ domain: Option.none() });
    expect(crossFieldErrors(decoded)).toEqual([]);
    expect(readFileSync(join(renderedDir, "src/index.html"), "utf8")).toContain("<title>@acme/rendered-docs</title>");
    expect(readFileSync(join(renderedDir, "README.md"), "utf8")).toContain("# @acme/rendered-docs");
    expect(renderedPkg).not.toContain("example-app-github-pages");

    const installed = join(Bun.resolveSync("@types/bun/package.json", checkout), "../../..");
    mkdirSync(join(renderedDir, "node_modules"));
    const abstract = "jive-abstract-app-github-pages";
    symlinkSync(checkout, join(renderedDir, "node_modules", abstract));
    for (const name of readdirSync(installed).filter((each) => each !== abstract)) {
      symlinkSync(join(installed, name), join(renderedDir, "node_modules", name));
    }
    expect((await run(["git", "init", "--quiet", "."], { cwd: renderedDir, env: {} })).exitCode).toBe(0);

    const buildPlan = await run(["bun", cli, "cicd", "build-plan"], { cwd: renderedDir, env: {} });
    expect({ exitCode: buildPlan.exitCode, stderr: buildPlan.exitCode === 0 ? "" : buildPlan.stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(Schema.decodeUnknownSync(Schema.fromJsonString(BuildPlan), { onExcessProperty: "error" })(buildPlan.stdout)).toEqual({
      tasks: [{ id: "base", runsOn: "ubuntu-latest", requiredSecrets: [] }],
      ordering: "parallel",
    });

    const build = await run(["bun", cli, "cicd", "build"], { cwd: renderedDir, env: {} });
    expect({ exitCode: build.exitCode, stderr: build.exitCode === 0 ? "" : build.stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(existsSync(join(renderedDir, "dist", "index.html"))).toBe(true);
    expect(readFileSync(join(renderedDir, "dist", ".nojekyll"), "utf8")).toBe("");
    expect(existsSync(join(renderedDir, "dist", "CNAME"))).toBe(false);
    expect(readFileSync(join(renderedDir, PACKAGE_SCHEMA_FILE), "utf8")).toBe(renderPackageSchema(PackageJsonSchema));

    const audit = await run(["bun", cli, "cicd", "audit"], { cwd: renderedDir, env: {} });
    expect({ exitCode: audit.exitCode, stderr: audit.exitCode === 0 ? "" : audit.stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(audit.stderr).toContain("dist is ready to publish");
  });
});

test("dev writes package.schema.json, and again when package.json changes", async () => {
  const schema = join(created, "package.schema.json");
  const dev = Bun.spawn(["bun", cli, "dev"], { cwd: created, env: currentEnvironment(), stdout: "ignore", stderr: "pipe" });
  try {
    while (!existsSync(schema)) await Bun.sleep(50);
    rmSync(schema);
    // The watch starts just after the first write, so the change is repeated until it is seen.
    const packageJson = readFileSync(join(created, "package.json"), "utf8");
    while (!existsSync(schema)) {
      writeFileSync(join(created, "package.json"), packageJson);
      await Bun.sleep(500);
    }
  } finally {
    dev.kill();
  }
  expect(await new Response(dev.stderr).text()).toContain(`Watching ${created} (package.json)`);
  expect(readFileSync(schema, "utf8")).toBe(renderPackageSchema(PackageJsonSchema));
});
