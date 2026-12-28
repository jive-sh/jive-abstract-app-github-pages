import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../../..");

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
    const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(manifest.dependencies?.["@jive-sh/server-client"]).toBeUndefined();
    expect(manifest.devDependencies?.["@jive-sh/server-client"]).toBeUndefined();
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
