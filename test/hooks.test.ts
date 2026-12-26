import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Option, Schema } from "effect";
import { currentEnvironment } from "jive-abstract-library";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { JivePackageConfig, PackageJsonSchema } from "../src";

/**
 * The hooks as the pipeline runs them: `bun run <hook>` in the fixture site (test/fixture), whose scripts run this
 * abstract's CLI from source. `deploy` runs only as far as its ID token check: past it, it asks the organization's
 * server to publish, which only a consumer's pipeline does (its logic is tested against fakes and a stand-in server in
 * src/internal/modules). `audit` runs in a package `create` wrote, since it checks a whole package, installed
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
  // Async spawn, never spawnSync, as the effect skill's testing rules ask.
  const proc = Bun.spawn([...command], { cwd: input.cwd, env: { ...currentEnvironment(), ...input.env }, stdout: "pipe", stderr: "pipe" });
  const [exitCode, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { exitCode, stdout, stderr };
}

const hook = (name: string, env: Record<string, string> = {}) => run(["bun", "run", name], { cwd: fixture, env });

afterAll(() => {
  rmSync(dist, { recursive: true, force: true });
  rmSync(scratch, { recursive: true, force: true });
});

describe("hooks", () => {
  test("get-config prints the validated jive block, and only that, on stdout", async () => {
    const { exitCode, stdout } = await hook("jive:cicd:get-config");
    expect(exitCode).toBe(0);
    const config = Schema.decodeUnknownSync(Schema.fromJsonString(JivePackageConfig))(stdout);
    expect(config["app-github-pages"]).toEqual({ buildScript: "build", outputDir: "dist", domain: Option.none() });
    expect(Option.fromUndefinedOr(config.cicd.requiredSecrets)).toEqual(Option.some([]));
    expect(stdout).toContain('"domain":null');
  });

  test("build runs the build script and adds .nojekyll, without a CNAME when domain is null", async () => {
    rmSync(dist, { recursive: true, force: true });
    const { exitCode, stderr } = await hook("jive:cicd:build");
    expect({ exitCode, stderr: exitCode === 0 ? "" : stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(existsSync(join(dist, "index.html"))).toBe(true);
    expect(readFileSync(join(dist, ".nojekyll"), "utf8")).toBe("");
    expect(existsSync(join(dist, "CNAME"))).toBe(false);
  });

  test("deploy-plan plans a deploy to the github.io URL, and only that JSON on stdout", async () => {
    const { exitCode, stdout } = await hook("jive:cicd:deploy:plan", { JIVE_DEPLOY_ENVIRONMENT: "Production", JIVE_PIPELINE_CONTEXT: JSON.stringify(context) });
    expect(exitCode).toBe(0);
    expect(stdout).toBe('{"deploy":true,"url":"https://jive-sh.github.io/github-pages-fixture/"}\n');
  });

  test("deploy-plan refuses an environment the package does not deploy", async () => {
    const { exitCode, stdout, stderr } = await hook("jive:cicd:deploy:plan", {
      JIVE_DEPLOY_ENVIRONMENT: "Staging",
      JIVE_PIPELINE_CONTEXT: JSON.stringify(context),
    });
    expect(exitCode).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain('"Staging" is not the environment this package deploys its site to');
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

  test("deploy asks GitHub at the address the job was given, and never prints the request token", async () => {
    const { exitCode, stdout, stderr } = await hook("jive:cicd:deploy", {
      ACTIONS_ID_TOKEN_REQUEST_URL: "not a url",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
      ...deployEnv,
    });
    expect(exitCode).toBe(1);
    expect(stderr).toContain("ACTIONS_ID_TOKEN_REQUEST_URL is not a URL");
    expect(stdout + stderr).not.toContain("request-token");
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
    expect(readdirSync(created).sort()).toEqual([".github", ".gitignore", "README.md", "package.json", "src", "tsconfig.json"]);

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
  const audit = () => run(["bun", cli, "cicd", "audit"], { cwd: created, env: {} });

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

  test("fails on a null in the site's code, naming its file and line", async () => {
    const source = join(created, "src", "banner.ts");
    writeFileSync(source, "/** The banner. */\nexport const banner = null;\n");
    const { exitCode, stdout, stderr } = await audit();
    rmSync(source);
    expect(exitCode).toBe(1);
    expect(stdout + stderr).toContain("null is banned");
    expect(stdout + stderr).toContain("src/banner.ts:2:23");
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
});
