import { describe, expect, test } from "bun:test";
import { Option, Record, Schema } from "effect";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../../..");

const PackageManifest = Schema.fromJsonString(
  Schema.Struct({
    dependencies: Schema.OptionFromOptionalKey(Schema.Record(Schema.String, Schema.String)),
    devDependencies: Schema.OptionFromOptionalKey(Schema.Record(Schema.String, Schema.String)),
  }),
);

function walkTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) results.push(...walkTsFiles(full));
    else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) results.push(full);
  }
  return results;
}

describe("GitHub Pages deploys make zero calls to @jive-sh/server", () => {
  test("package.json does not depend on @jive-sh/server-client", () => {
    const manifest = Schema.decodeUnknownSync(PackageManifest)(readFileSync(join(ROOT, "package.json"), "utf8"));
    expect(Option.flatMap(manifest.dependencies, Record.get("@jive-sh/server-client"))).toEqual(Option.none());
    expect(Option.flatMap(manifest.devDependencies, Record.get("@jive-sh/server-client"))).toEqual(Option.none());
  });

  test("src/ contains zero references to @jive-sh/server-client, organizationBuildPlan, api.jive.sh, jive login --cicd, or jive provision", () => {
    const forbidden = [
      /@jive-sh\/server-client/,
      /\borganizationBuildPlan\b/,
      /api\.jive\.sh/,
      /jive\s+login\s+--cicd/,
      /jive\s+provision\b/,
      /\bpipelineSessions\b/,
      /\bconnectorCredentials\b/,
    ];
    const violations: string[] = [];
    for (const file of walkTsFiles(join(ROOT, "src"))) {
      const content = readFileSync(file, "utf8");
      const rel = relative(ROOT, file);
      for (const pattern of forbidden) {
        if (pattern.test(content)) violations.push(`${rel} matches ${pattern.source}`);
      }
    }
    expect(violations).toEqual([]);
  });
});
