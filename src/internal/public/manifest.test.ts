import { describe, expect, test } from "bun:test";
import { Option, Schema, Struct } from "effect";
import { renderPackageJsonSchema } from "../common/package-schema";
import { AppGithubPagesSchema, PackageJsonSchema, crossFieldErrors, resolvedSiteDeployTarget, siteDeployTarget } from "./manifest";

function legacyManifestWith(overrides: { readonly cicd: object; readonly site: object }) {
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

function planManifestWith(site: object = {}) {
  return {
    $schema: "./package.schema.json",
    name: "@jive-sh/docs",
    version: "0.1.0",
    license: "MIT",
    scripts: {
      ...Object.fromEntries(
        ["build:plan", "build", "audit", "deploy:plan", "upload-artifacts", "deploy"].map((hook) => [
          `jive:cicd:${hook}`,
          `jive-app-github-pages cicd ${hook.replace(":", "-")}`,
        ]),
      ),
      build: "astro build",
    },
    jive: {
      "app-github-pages": { buildScript: "build", outputDir: "dist", domain: "docs.jive.sh", ...site },
    },
  };
}

const decode = Schema.decodeUnknownSync(PackageJsonSchema);
const manifest = legacyManifestWith({ cicd: {}, site: {} });
const withCicd = (cicd: object) => legacyManifestWith({ cicd, site: {} });
const withSite = (site: object) => legacyManifestWith({ cicd: {}, site });
const deploy = (branches: object, previews = false) => ({ deploy: { verb: "Deploy to", branches, previews, sequentially: true } });

describe("schema", () => {
  test("decodes a valid migrated plan-mode manifest without jive.cicd", () => {
    const decoded = decode(planManifestWith());
    expect(decoded.jive.cicd).toEqual(Option.none());
    expect(decoded.jive["app-github-pages"]).toEqual({ buildScript: "build", outputDir: "dist", domain: Option.some("docs.jive.sh") });
    expect(crossFieldErrors(decoded)).toEqual([]);
    expect(resolvedSiteDeployTarget(decoded.jive.cicd)).toEqual(Option.some({ branch: "main", environment: "Production" }));
  });

  test("rejects a manifest that omits both jive:cicd:build:plan and jive.cicd", () => {
    const raw = legacyManifestWith({ cicd: {}, site: {} });
    expect(() => decode({ ...raw, jive: { "app-github-pages": raw.jive["app-github-pages"] } })).toThrow(
      'jive.cicd is required when scripts does not define "jive:cicd:build:plan"',
    );
  });

  test("decodes a valid legacy manifest, the domain as an Option", () => {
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

  test("the JSON Schema describes domain as a hostname or null and forbids preview deployments", () => {
    const rendered = renderPackageJsonSchema(PackageJsonSchema);
    expect(rendered).toContain("The site's custom domain");
    expect(rendered).toContain('"type": "null"');
    const SchemaInspector = Schema.Struct({
      properties: Schema.Struct({
        jive: Schema.Struct({
          allOf: Schema.Array(Schema.Struct({ properties: Schema.Record(Schema.String, Schema.Unknown) })),
          properties: Schema.Struct({
            "app-github-pages": Schema.Struct({
              allOf: Schema.Array(Schema.Struct({ properties: Schema.Record(Schema.String, Schema.Unknown) })),
            }),
            cicd: Schema.Struct({
              properties: Schema.Struct({
                deploy: Schema.Struct({
                  properties: Schema.Struct({
                    previews: Schema.Struct({
                      enum: Schema.OptionFromOptionalKey(Schema.Array(Schema.Unknown)),
                      const: Schema.OptionFromOptionalKey(Schema.Unknown),
                    }),
                  }),
                }),
              }),
            }),
          }),
        }),
      }),
    });
    const parsed = Schema.decodeUnknownSync(Schema.fromJsonString(SchemaInspector))(rendered);
    expect(parsed.properties.jive.allOf).toEqual([{ properties: { preview: false, previews: false } }]);
    expect(parsed.properties.jive.properties["app-github-pages"].allOf).toEqual([{ properties: { preview: false, previews: false } }]);
    const previewsSchema = parsed.properties.jive.properties.cicd.properties.deploy.properties.previews;
    const isLiteralFalse =
      Option.contains(previewsSchema.const, false) || Option.exists(previewsSchema.enum, (values) => values.length === 1 && values[0] === false);
    expect(isLiteralFalse).toBe(true);
  });

  test("rejects cicd.deploy.previews: true at schema decode time", () => {
    expect(() => decode(withCicd(deploy({ main: ["Production"] }, true)))).toThrow();
  });
});

describe("crossFieldErrors", () => {
  test("passes a valid legacy manifest", () => {
    expect(crossFieldErrors(decode(manifest))).toEqual([]);
  });

  test("passes a legacy manifest that leaves out requiredSecrets, which needs none", () => {
    const { scripts, jive } = decode(manifest);
    expect(
      crossFieldErrors({
        scripts,
        jive: { ...jive, cicd: Option.map(jive.cicd, (cicd) => Struct.omit(cicd, ["requiredSecrets"])) },
      }),
    ).toEqual([]);
  });

  test.each([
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

  test("refuses previews on if passed directly to crossFieldErrors", () => {
    const { scripts, jive } = decode(manifest);
    expect(
      crossFieldErrors({
        scripts,
        jive: {
          ...jive,
          cicd: Option.map(jive.cicd, (cicd) => ({ ...cicd, deploy: { ...cicd.deploy, previews: true } })),
        },
      }),
    ).toEqual([expect.stringContaining("cicd.deploy.previews must be false")]);
  });

  test("refuses a buildScript that is missing or is a hook in both plan and legacy manifests", () => {
    expect(crossFieldErrors(decode(withSite({ buildScript: "compile" })))).toEqual([
      expect.stringContaining('"compile", which is not a script in package.json'),
    ]);
    expect(crossFieldErrors(decode(withSite({ buildScript: "jive:cicd:build" })))).toEqual([expect.stringContaining("a hook script")]);
    expect(crossFieldErrors(decode(planManifestWith({ buildScript: "compile" })))).toEqual([
      expect.stringContaining('"compile", which is not a script in package.json'),
    ]);
    expect(crossFieldErrors(decode(planManifestWith({ buildScript: "jive:cicd:build:plan" })))).toEqual([expect.stringContaining("a hook script")]);
  });

  test("allows a legacy package that never deploys", () => {
    const decoded = decode(withCicd(deploy({})));
    expect(crossFieldErrors(decoded)).toEqual([]);
    const cicd = Option.getOrThrow(decoded.jive.cicd);
    expect(siteDeployTarget(cicd)).toEqual(Option.none());
    expect(resolvedSiteDeployTarget(decoded.jive.cicd)).toEqual(Option.none());
  });

  test("names the one deploy target", () => {
    const cicd = Option.getOrThrow(decode(manifest).jive.cicd);
    expect(siteDeployTarget(cicd)).toEqual(Option.some({ branch: "main", environment: "Production" }));
    expect(resolvedSiteDeployTarget(Option.some(cicd))).toEqual(Option.some({ branch: "main", environment: "Production" }));
  });
});
