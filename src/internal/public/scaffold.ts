import { Option } from "effect";
import { REQUIRED_SCRIPTS } from "jive-abstract-library";
import { ABSTRACT_PACKAGE_NAME, CLI_CMD_NAME } from "../common/constants";
import { ABSTRACT_KEY, DEPLOY_TOKEN_SECRET } from "./manifest";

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
  return `${JSON.stringify(value, null, 2)}\n`;
}

function lines(...text: ReadonlyArray<string>): string {
  return `${text.join("\n")}\n`;
}

/** The hook each `jive:cicd:*` script runs: the script's name after the prefix, with `deploy:plan` as `deploy-plan`. */
function hookCommand(script: (typeof REQUIRED_SCRIPTS)[number]): string {
  return `${CLI_CMD_NAME} cicd ${script.slice("jive:cicd:".length).replace(":", "-")}`;
}

/**
 * Jive's standard caller. It grants only what the shared pipeline's jobs get, the checkout's `contents: read` and
 * `id-token: write`: the deploy pushes with the deploy token Jive's server mints for the deploy job, never the job's.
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
  "# The shared pipeline's jobs get an ID token and the checkout's read, nothing more; Jive's server decides from the",
  `# ID token what the pipeline may reach, and mints the deploy job the ${DEPLOY_TOKEN_SECRET} it pushes gh-pages with.`,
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

const GITIGNORE = lines("node_modules", "dist", ".DS_Store", "package.schema.json");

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
    "- The repository's GitHub Pages source must be the `gh-pages` branch at `/`; the first deploy says so if it is not.",
    `- The deploy pushes with \`${DEPLOY_TOKEN_SECRET}\`, a token Jive's server mints for the deploy job from Jive's GitHub`,
    "  App, limited to this repository, with Contents write and Pages read. The app must be installed on the repository's",
    "  GitHub organization: https://github.com/apps/jive-connector/installations/new",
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
      devDependencies: { [ABSTRACT_PACKAGE_NAME]: `^${input.abstractVersion}` },
      jive: {
        cicd: {
          deploy: { verb: "Deploy to", branches: { main: ["Production"] }, previews: false, sequentially: true },
          runsOnPullRequests: true,
          runsOn: "ubuntu-latest",
          requiredSecrets: [DEPLOY_TOKEN_SECRET],
        },
        [ABSTRACT_KEY]: { buildScript: "build", outputDir: "dist", domain: Option.getOrNull(input.domain) },
      },
    }),
    ".gitignore": GITIGNORE,
    ".github/workflows/pipeline.yml": PIPELINE_YML,
    "src/index.html": indexHtml(input),
    "README.md": readme(input),
  };
}
