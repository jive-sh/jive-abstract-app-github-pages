import { expect, test } from "bun:test";
import { Option, Schema } from "effect";
import { PackageJsonSchema, crossFieldErrors } from "./manifest";
import { scaffoldFiles } from "./scaffold";

test.each([
  { domain: Option.some("docs.example.com") },
  { domain: Option.none<string>() },
])("a scaffolded package.json passes every manifest rule (domain $domain)", ({ domain }) => {
  const files = scaffoldFiles({ packageName: "@acme/docs", domain, abstractVersion: "0.1.0" });
  const packageJson = Schema.decodeUnknownSync(PackageJsonSchema)(JSON.parse(files["package.json"]!));
  expect(crossFieldErrors(packageJson)).toEqual([]);
  expect(packageJson.jive["app-github-pages"].domain).toEqual(domain);
  expect(packageJson.scripts["jive:cicd:deploy:plan"]).toBe("jive-app-github-pages cicd deploy-plan");
  expect(packageJson.devDependencies).toEqual(Option.some({ "jive-abstract-app-github-pages": "^0.1.0" }));
});

test("the scaffolded pipeline is the standard caller, granting only the ID token and the checkout's read", () => {
  const pipeline = scaffoldFiles({ packageName: "@acme/docs", domain: Option.none(), abstractVersion: "0.1.0" })[".github/workflows/pipeline.yml"]!;
  expect(pipeline).toContain("permissions:\n  contents: read\n  id-token: write\n");
  expect(pipeline).toContain("uses: jive-sh/jive/.github/workflows/reusable-pipeline.yml@main");
  expect(pipeline.match(/: write$/gm)).toEqual([": write"]);
});

test("a scaffolded package needs no secret: the organization's server publishes the site", () => {
  const files = scaffoldFiles({ packageName: "@acme/docs", domain: Option.none(), abstractVersion: "0.1.0" });
  expect(JSON.parse(files["package.json"]!).jive.cicd.requiredSecrets).toEqual([]);
  expect(files["README.md"]).not.toContain("GH_PAGES_DEPLOY_TOKEN");
});
