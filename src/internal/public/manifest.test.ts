import { describe, expect, test } from "bun:test";
import { Option, Schema, Struct } from "effect";
import { AppGithubPagesSchema, PackageJsonSchema, crossFieldErrors, siteDeployTarget } from "./manifest";

function manifestWith(overrides: { readonly cicd: object; readonly site: object }) {
  return {
    $schema: "./package.schema.json",
    name: "@jive-sh/docs",
    version: "0.1.0",
    license: "MIT",
    scripts: {
      ...Object.fromEntries(
        ["get-config", "build", "audit", "deploy:plan", "upload-artifacts", "deploy"].map((hook) => [
          `jive:cicd:${hook}`,
          `jive-app-github-pages cicd ${hook}`,
        ]),
      ),
      build: "astro build",
    },
    jive: {
      cicd: {
        deploy: { verb: "Deploy to", branches: { main: ["Production"] }, previews: false, sequentially: true },
        runsOnPullRequests: true,
        runsOn: "ubuntu-latest",
        requiredSecrets: [],
        ...overrides.cicd,
      },
      "app-github-pages": { buildScript: "build", outputDir: "dist", domain: "docs.jive.sh", ...overrides.site },
    },
  };
}

const decode = Schema.decodeUnknownSync(PackageJsonSchema);
const manifest = manifestWith({ cicd: {}, site: {} });
const withCicd = (cicd: object) => manifestWith({ cicd, site: {} });
const withSite = (site: object) => manifestWith({ cicd: {}, site });
const deploy = (branches: object, previews = false) => ({ deploy: { verb: "Deploy to", branches, previews, sequentially: true } });

describe("schema", () => {
  test("decodes a valid manifest, the domain as an Option", () => {
    const decoded = decode(manifest);
    expect(decoded.jive["app-github-pages"]).toEqual({ buildScript: "build", outputDir: "dist", domain: Option.some("docs.jive.sh") });
    const withoutDomain = Schema.decodeUnknownSync(Schema.fromJsonString(AppGithubPagesSchema))('{"buildScript":"build","outputDir":"dist","domain":null}');
    expect(withoutDomain).toEqual({ buildScript: "build", outputDir: "dist", domain: Option.none() });
  });

  test.each([{ domain: "https://docs.jive.sh" }, { domain: "Docs.Jive.sh" }, { domain: "docs.jive.sh/" }, { domain: "localhost" }])(
    "rejects the domain $domain, which is not a bare lowercase hostname",
    ({ domain }) => {
      expect(() => decode(withSite({ domain }))).toThrow();
    },
  );

  test.each([
    { outputDir: "/var/www", reason: "must be relative to the package" },
    { outputDir: ".", reason: "is the package itself" },
    { outputDir: "./", reason: "is the package itself" },
    { outputDir: "../site", reason: "must stay inside the package" },
  ])("rejects the outputDir $outputDir", ({ outputDir, reason }) => {
    expect(() => decode(withSite({ outputDir }))).toThrow(reason);
  });

  test("the JSON Schema describes domain as a hostname or null", () => {
    const document = Schema.toJsonSchemaDocument(PackageJsonSchema);
    const text = JSON.stringify(document);
    expect(text).toContain("The site's custom domain");
    expect(text).toContain('"type":"null"');
  });
});

describe("crossFieldErrors", () => {
  test("passes a valid manifest", () => {
    expect(crossFieldErrors(decode(manifest))).toEqual([]);
  });

  test("passes a manifest that leaves out requiredSecrets, which needs none", () => {
    const { scripts, jive } = decode(manifest);
    expect(crossFieldErrors({ scripts, jive: { ...jive, cicd: Struct.omit(jive.cicd, ["requiredSecrets"]) } })).toEqual([]);
  });

  test.each([
    { case: "previews on", cicd: deploy({ main: ["Production"] }, true), error: "cicd.deploy.previews must be false" },
    { case: "two environments", cicd: deploy({ main: ["Staging", "Production"] }), error: 'it deploys "Staging" from "main", "Production" from "main"' },
    { case: "two branches", cicd: deploy({ main: ["Production"], release: ["Production"] }), error: "at most one environment from one branch" },
    {
      case: "the retired GH_PAGES_DEPLOY_TOKEN",
      cicd: { requiredSecrets: ["GH_PAGES_DEPLOY_TOKEN"] },
      error: 'cicd.requiredSecrets must not list "GH_PAGES_DEPLOY_TOKEN"',
    },
  ])("refuses $case", ({ cicd, error }) => {
    expect(crossFieldErrors(decode(withCicd(cicd)))).toEqual([expect.stringContaining(error)]);
  });

  test("refuses a buildScript that is missing or is a hook", () => {
    expect(crossFieldErrors(decode(withSite({ buildScript: "compile" })))).toEqual([
      expect.stringContaining('"compile", which is not a script in package.json'),
    ]);
    expect(crossFieldErrors(decode(withSite({ buildScript: "jive:cicd:build" })))).toEqual([expect.stringContaining("a hook script")]);
  });

  test("allows a package that never deploys", () => {
    const decoded = decode(withCicd(deploy({})));
    expect(crossFieldErrors(decoded)).toEqual([]);
    expect(siteDeployTarget(decoded.jive.cicd)).toEqual(Option.none());
  });

  test("names the one deploy target", () => {
    expect(siteDeployTarget(decode(manifest).jive.cicd)).toEqual(Option.some({ branch: "main", environment: "Production" }));
  });
});
