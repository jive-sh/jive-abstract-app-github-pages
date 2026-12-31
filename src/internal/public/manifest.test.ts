import { BunFileSystem } from "@effect/platform-bun";
import { afterAll, describe, expect, test } from "bun:test";
import { Effect, Option, Record, Schema, Struct, pipe, type FileSystem } from "effect";
import { PACKAGE_SCHEMA_FILE, PACKAGE_SCHEMA_REF, auditPackageManifest, buildPackageManifest, renderPackageSchema } from "jive-abstract-library";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateAppGithubPagesManifestIn } from "../modules/package/impl";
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
    const rendered = renderPackageSchema(PackageJsonSchema);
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

  test("rejects missing or mismatched $schema", () => {
    const raw = planManifestWith();
    expect(() => decode({ ...raw, $schema: "./other.schema.json" })).toThrow();
    expect(() => decode(Record.remove(raw, "$schema"))).toThrow();
  });
});

describe("buildPackageManifest and auditPackageManifest", () => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "github-pages-manifest-")));
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));

  const runFs = <A>(effect: Effect.Effect<A, string, FileSystem.FileSystem>) =>
    Effect.runPromise(Effect.result(pipe(effect, Effect.provide(BunFileSystem.layer))));

  test("buildPackageManifest generates package.schema.json and auditPackageManifest validates schema and preview keys", async () => {
    const dir = mkdtempSync(join(scratch, "site-"));
    const packageJsonPath = join(dir, "package.json");
    const schemaPath = join(dir, PACKAGE_SCHEMA_FILE);
    const validRaw = planManifestWith();
    writeFileSync(packageJsonPath, `${JSON.stringify(validRaw, JSON.parse("null"), 2)}\n`);
    const manifestInput = { rootDir: dir, schema: PackageJsonSchema, maybeJsonSchema: Option.none() };
    const validate = validateAppGithubPagesManifestIn(dir);

    const built = await runFs(buildPackageManifest(manifestInput, validate));
    expect(built._tag).toBe("Success");
    expect(readFileSync(schemaPath, "utf8")).toBe(renderPackageSchema(PackageJsonSchema));

    const passed = await runFs(auditPackageManifest(manifestInput, validate));
    expect(passed._tag).toBe("Success");

    rmSync(schemaPath);
    const missing = await runFs(auditPackageManifest(manifestInput, validate));
    expect(missing._tag).toBe("Failure");
    if (missing._tag === "Failure") expect(missing.failure).toContain(`${PACKAGE_SCHEMA_FILE} is missing`);

    writeFileSync(schemaPath, "{}\n");
    const stale = await runFs(auditPackageManifest(manifestInput, validate));
    expect(stale._tag).toBe("Failure");
    if (stale._tag === "Failure") expect(stale.failure).toContain(`${PACKAGE_SCHEMA_FILE} is out of date`);

    writeFileSync(schemaPath, renderPackageSchema(PackageJsonSchema));
    writeFileSync(packageJsonPath, `${JSON.stringify({ ...validRaw, $schema: "./other.schema.json" }, JSON.parse("null"), 2)}\n`);
    const wrongRef = await runFs(auditPackageManifest(manifestInput, validate));
    expect(wrongRef._tag).toBe("Failure");
    if (wrongRef._tag === "Failure") expect(wrongRef.failure).toContain(`must declare "$schema": "${PACKAGE_SCHEMA_REF}"`);

    const withPreview = { ...validRaw, jive: { "app-github-pages": { ...validRaw.jive["app-github-pages"], previews: true } } };
    writeFileSync(packageJsonPath, `${JSON.stringify(withPreview, JSON.parse("null"), 2)}\n`);
    const excessPreview = await runFs(auditPackageManifest(manifestInput, validate));
    expect(excessPreview._tag).toBe("Failure");
    if (excessPreview._tag === "Failure") expect(excessPreview.failure).toContain("previews");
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
