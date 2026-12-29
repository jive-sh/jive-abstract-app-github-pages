import { Formatter, Option, Schema } from "effect";
import { REQUIRED_SCRIPTS } from "jive-abstract-library";
import { ABSTRACT_PACKAGE_NAME, CLI_CMD_NAME } from "../common/constants";
import { ABSTRACT_KEY, AppGithubPagesSchema } from "./manifest";

/** What a new package is scaffolded from. */
export interface ScaffoldInput {
  /** The new package's npm name, e.g. "@acme/docs". */
  readonly packageName: string;
  /** The custom domain to serve it at, e.g. "docs.example.com"; none for `<owner>.github.io/<repository>`. */
  readonly domain: Option.Option<string>;
  /** The version of this abstract the package starts on, as a dev dependency. */
  readonly abstractVersion: string;
}

/** Files to write, by path relative to the package root. */
export type ScaffoldFiles = Readonly<Record<string, string>>;

function json(value: unknown): string {
  return `${Formatter.formatJson(value, { space: 2 })}\n`;
}

function lines(...text: ReadonlyArray<string>): string {
  return `${text.join("\n")}\n`;
}

/**
 * The site block as package.json holds it. A domain is written as it was given: every hook checks it and says what is
 * wrong with it, so the scaffold doesn't check it as well.
 */
const encodeSite = Schema.encodeSync(AppGithubPagesSchema, {
  disableChecks: true,
});

/** The hook each `jive:cicd:*` script runs: the script's name after the prefix, with `deploy:plan` as `deploy-plan`. */
function hookCommand(script: (typeof REQUIRED_SCRIPTS)[number]): string {
  return `${CLI_CMD_NAME} cicd ${script.slice("jive:cicd:".length).replace(":", "-")}`;
}

/**
 * Jive's standard caller. It grants only what the shared pipeline's jobs get, the checkout's `contents: read` and
 * `id-token: write`: the organization's server verifies the deploy job's ID token, and its connector publishes the site.
 */
const PIPELINE_YML = lines(
  "name: CI/CD Pipeline",
  "",
  "concurrency:",
  "  group: ${{ github.workflow }}-${{ github.ref }}",
  "  cancel-in-progress: true",
  "",
  "on:",
  "  pull_request:",
  "  push:",
  "  workflow_dispatch:",
  "",
  "# The shared pipeline's jobs get an ID token and the checkout's read, nothing more. The organization's server verifies",
  "# the deploy job's ID token, and its GitHub connector publishes the built site to gh-pages for it.",
  "permissions:",
  "  contents: read",
  "  id-token: write",
  "",
  "jobs:",
  "  pipeline:",
  "    name: Pipeline",
  "    uses: jive-sh/jive/.github/workflows/reusable-pipeline.yml@main",
  "    secrets: inherit",
);

const RENOVATE_JSON = json({
  $schema: "https://docs.renovatebot.com/renovate-schema.json",
  extends: ["github>jive-sh/.github"],
});

const GITIGNORE = lines("node_modules", "dist", ".DS_Store", "package.schema.json");

/**
 * The strict settings every Jive package type-checks with, plus the browser's types. The new site has no TypeScript yet;
 * this is here because the audit fails its first script without it. It extends this package's own tsconfig.json, which
 * extends jive-abstract-library's: an isolated install lets a site reach only the packages it depends on itself.
 */
const TSCONFIG = json({
  extends: `${ABSTRACT_PACKAGE_NAME}/tsconfig.json`,
  compilerOptions: { lib: ["ESNext", "DOM", "DOM.Iterable"] },
});

function indexHtml(input: ScaffoldInput): string {
  return lines(
    "<!doctype html>",
    '<html lang="en">',
    "  <head>",
    '    <meta charset="utf-8" />',
    '    <meta name="viewport" content="width=device-width, initial-scale=1" />',
    `    <title>${input.packageName}</title>`,
    "  </head>",
    "  <body>",
    `    <h1>${input.packageName}</h1>`,
    "  </body>",
    "</html>",
  );
}

function readme(input: ScaffoldInput): string {
  const served = Option.match(input.domain, {
    onNone: () => "at `https://<owner>.github.io/<repository>/`",
    onSome: (domain) => `at \`${domain}\`, once its DNS record points at GitHub Pages`,
  });
  return lines(
    `# ${input.packageName}`,
    "",
    `A static site served by GitHub Pages ${served}. It extends \`${ABSTRACT_PACKAGE_NAME}\`, whose \`${CLI_CMD_NAME}\``,
    "CLI builds it and, on every push to `main`, publishes it to the `gh-pages` branch and has GitHub Pages build it.",
    "",
    "- `src/index.html` is the site; `bun run build` bundles it into `dist/` with Bun's HTML bundler. Replace the",
    `  \`build\` script with any generator that writes the site into \`jive.${ABSTRACT_KEY}.outputDir\`.`,
    `- \`bun run dev\` keeps \`package.schema.json\` current, so your editor checks the \`jive\` block in package.json.`,
    "- `bun run jive:cicd:audit` type-checks, tests, lints and format-checks the site's own code, then checks the built site.",
    "  A new site has no code to check yet: `tsconfig.json` and `@types/bun` are here for its first script and test.",
    '- In a Bun workspace with isolated installs, Bun\'s default there, add `"preserveSymlinks": false` to the',
    "  `compilerOptions` in `tsconfig.json`. The audit says so when a site with TypeScript needs it.",
    "- The repository's GitHub Pages source must be the `gh-pages` branch at `/`; the first deploy says so if it is not.",
    "- The deploy needs no secret: it publishes the site through the GitHub connector of the repository's Jive organization",
    "  (`jive org <owner> on static-site-host.site`), which publishes for this repository's own deploy job on `main` only.",
  );
}

/** Every file a new GitHub Pages package starts with. */
export function scaffoldFiles(input: ScaffoldInput): ScaffoldFiles {
  return {
    "package.json": json({
      $schema: "./package.schema.json",
      name: input.packageName,
      version: "0.1.0",
      license: "MIT",
      type: "module",
      scripts: {
        ...Object.fromEntries(REQUIRED_SCRIPTS.map((script) => [script, hookCommand(script)])),
        build: "bun build ./src/index.html --outdir dist",
        dev: `${CLI_CMD_NAME} dev`,
      },
      // The shared tsconfig.json names Bun's types. TypeScript itself comes with the abstract.
      devDependencies: {
        "@types/bun": "^1.3.14",
        [ABSTRACT_PACKAGE_NAME]: `^${input.abstractVersion}`,
      },
      jive: {
        cicd: {
          deploy: {
            verb: "Deploy to",
            branches: { main: ["Production"] },
            previews: false,
            sequentially: true,
          },
          runsOnPullRequests: true,
          runsOn: "ubuntu-latest",
          requiredSecrets: [],
        },
        [ABSTRACT_KEY]: encodeSite({
          buildScript: "build",
          outputDir: "dist",
          domain: input.domain,
        }),
      },
    }),
    ".gitignore": GITIGNORE,
    "renovate.json": RENOVATE_JSON,
    ".github/workflows/pipeline.yml": PIPELINE_YML,
    "tsconfig.json": TSCONFIG,
    "src/index.html": indexHtml(input),
    "README.md": readme(input),
  };
}
