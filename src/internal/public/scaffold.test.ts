import { expect, test } from "bun:test";
import { Option, Record, Schema, pipe } from "effect";
import { jive } from "../../../package.json";
import { PACKAGE_SCHEMA_FILE, renderPackageJsonSchema } from "../common/package-schema";
import { PackageJsonSchema, crossFieldErrors } from "./manifest";
import { scaffoldFiles } from "./scaffold";

/** One scaffolded file's text; a file the scaffold doesn't write fails the test. */
const scaffolded = (path: string, maybeDomain: Option.Option<string>): string =>
  pipe(scaffoldFiles({ packageName: "@acme/docs", domain: maybeDomain, abstractVersion: "0.10.0" }), Record.get(path), Option.getOrThrow);

test.each([{ domain: Option.some("docs.example.com") }, { domain: Option.none<string>() }])(
  "a scaffolded package.json passes every manifest rule (domain $domain)",
  ({ domain }) => {
    const packageJson = Schema.decodeUnknownSync(Schema.fromJsonString(PackageJsonSchema))(scaffolded("package.json", domain));
    expect(crossFieldErrors(packageJson)).toEqual([]);
    expect(packageJson.jive.cicd).toEqual(Option.none());
    expect(packageJson.jive["app-github-pages"].domain).toEqual(domain);
    expect(Option.fromUndefinedOr(packageJson.scripts["jive:cicd:build:plan"])).toEqual(Option.some("jive-app-github-pages cicd build-plan"));
    expect(packageJson.scripts["jive:cicd:deploy:plan"]).toBe("jive-app-github-pages cicd deploy-plan");
    expect(packageJson.devDependencies).toEqual(Option.some({ "@types/bun": "^1.3.14", "jive-abstract-app-github-pages": "^0.10.0" }));
  },
);

test.each([
  { name: "a domain", domain: Option.some("docs.example.com"), written: '"docs.example.com"' },
  { name: "no domain", domain: Option.none<string>(), written: "null" },
  { name: "a domain the hooks refuse, which they report", domain: Option.some("https://docs.example.com"), written: '"https://docs.example.com"' },
])("the scaffolded package.json holds $name as $written", ({ domain, written }) => {
  expect(scaffolded("package.json", domain)).toBe(`{
  "$schema": "./package.schema.json",
  "name": "@acme/docs",
  "version": "0.1.0",
  "license": "MIT",
  "type": "module",
  "scripts": {
    "jive:cicd:build:plan": "jive-app-github-pages cicd build-plan",
    "jive:cicd:build": "jive-app-github-pages cicd build",
    "jive:cicd:audit": "jive-app-github-pages cicd audit",
    "jive:cicd:deploy:plan": "jive-app-github-pages cicd deploy-plan",
    "jive:cicd:upload-artifacts": "jive-app-github-pages cicd upload-artifacts",
    "jive:cicd:deploy": "jive-app-github-pages cicd deploy",
    "build": "bun build ./src/index.html --outdir dist",
    "dev": "jive-app-github-pages dev"
  },
  "devDependencies": {
    "@types/bun": "^1.3.14",
    "jive-abstract-app-github-pages": "^0.10.0"
  },
  "jive": {
    "app-github-pages": {
      "buildScript": "build",
      "outputDir": "dist",
      "domain": ${written}
    }
  }
}
`);
});

test("the scaffolded tsconfig.json extends the one package the site depends on, and knows the browser", () => {
  expect(scaffolded("tsconfig.json", Option.none())).toBe(`{
  "extends": "jive-abstract-app-github-pages/tsconfig.json",
  "compilerOptions": {
    "lib": [
      "ESNext",
      "DOM",
      "DOM.Iterable"
    ]
  }
}
`);
});

test("this package publishes the tsconfig.json a scaffolded one extends", () => {
  expect(jive.library.copy).toContain("tsconfig.json");
});

test("the scaffolded pipeline is the standard caller, granting only the ID token and the checkout's read", () => {
  const pipeline = scaffolded(".github/workflows/pipeline.yml", Option.none());
  expect(pipeline).toContain("permissions:\n  contents: read\n  id-token: write\n");
  expect(pipeline).toContain("uses: jive-sh/jive/.github/workflows/reusable-pipeline.yml@main");
  expect(pipeline.split("\n").filter((line) => line.endsWith(": write"))).toEqual(["  id-token: write"]);
});

test("a scaffolded package uses build:plan, omits jive.cicd, writes package.schema.json, and needs no secret", () => {
  const pkg = scaffolded("package.json", Option.none());
  expect(pkg).not.toContain('"cicd"');
  expect(pkg).not.toContain("jive:cicd:get-config");
  expect(scaffolded(PACKAGE_SCHEMA_FILE, Option.none())).toBe(renderPackageJsonSchema(PackageJsonSchema));
  expect(scaffolded("README.md", Option.none())).not.toContain("GH_PAGES_DEPLOY_TOKEN");
});
