import { BunFileSystem } from "@effect/platform-bun";
import { afterAll, describe, expect, test } from "bun:test";
import { Effect, FileSystem, Result, pipe } from "effect";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PackageJsonSchema } from "../public/manifest";
import { CLI_CMD_NAME } from "./constants";
import { PACKAGE_SCHEMA_FILE, PACKAGE_SCHEMA_REF, checkPackageJsonSchema, renderPackageJsonSchema, writePackageJsonSchema } from "./package-schema";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "github-pages-package-schema-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const runFs = <A>(effect: Effect.Effect<A, string, FileSystem.FileSystem>) =>
  Effect.runPromise(Effect.result(pipe(effect, Effect.provide(BunFileSystem.layer))));

describe("package-schema", () => {
  test("renderPackageJsonSchema renders draft-07 JSON Schema with additionalProperties and banned generated fields", () => {
    const rendered = renderPackageJsonSchema(PackageJsonSchema);
    const parsed: Record<string, unknown> = JSON.parse(rendered);
    expect(parsed["$schema"]).toBe("http://json-schema.org/draft-07/schema#");
    expect(parsed["additionalProperties"]).toBe(true);
    expect(rendered).toContain('"app-github-pages"');
    expect(rendered.endsWith("\n")).toBe(true);
  });

  test("writePackageJsonSchema creates, skips when current, and overwrites when stale", async () => {
    const dir = mkdtempSync(join(scratch, "write-"));
    const schemaPath = join(dir, PACKAGE_SCHEMA_FILE);

    const first = await runFs(writePackageJsonSchema({ rootDir: dir, schema: PackageJsonSchema }));
    expect(first).toEqual(Result.succeed(true));
    expect(readFileSync(schemaPath, "utf8")).toBe(renderPackageJsonSchema(PackageJsonSchema));

    const second = await runFs(writePackageJsonSchema({ rootDir: dir, schema: PackageJsonSchema }));
    expect(second).toEqual(Result.succeed(false));

    writeFileSync(schemaPath, "{}\n");
    const third = await runFs(writePackageJsonSchema({ rootDir: dir, schema: PackageJsonSchema }));
    expect(third).toEqual(Result.succeed(true));
    expect(readFileSync(schemaPath, "utf8")).toBe(renderPackageJsonSchema(PackageJsonSchema));
  });

  test("checkPackageJsonSchema passes when current and fails on wrong $schema, missing file, or stale file", async () => {
    const dir = mkdtempSync(join(scratch, "check-"));
    const schemaPath = join(dir, PACKAGE_SCHEMA_FILE);

    const wrongRef = await runFs(
      checkPackageJsonSchema({
        rootDir: dir,
        packageJsonSchemaRef: "./other.schema.json",
        schema: PackageJsonSchema,
        cliName: CLI_CMD_NAME,
      }),
    );
    expect(wrongRef._tag).toBe("Failure");
    if (wrongRef._tag === "Failure") {
      expect(wrongRef.failure).toContain(`package.json must set "$schema": "${PACKAGE_SCHEMA_REF}"`);
    }

    const missing = await runFs(
      checkPackageJsonSchema({
        rootDir: dir,
        packageJsonSchemaRef: PACKAGE_SCHEMA_REF,
        schema: PackageJsonSchema,
        cliName: CLI_CMD_NAME,
      }),
    );
    expect(missing._tag).toBe("Failure");
    if (missing._tag === "Failure") {
      expect(missing.failure).toContain(`${PACKAGE_SCHEMA_FILE} is missing; run \`bun run jive:cicd:build\` or \`${CLI_CMD_NAME} dev\``);
    }

    writeFileSync(schemaPath, "{}\n");
    const stale = await runFs(
      checkPackageJsonSchema({
        rootDir: dir,
        packageJsonSchemaRef: PACKAGE_SCHEMA_REF,
        schema: PackageJsonSchema,
        cliName: CLI_CMD_NAME,
      }),
    );
    expect(stale._tag).toBe("Failure");
    if (stale._tag === "Failure") {
      expect(stale.failure).toContain(`${PACKAGE_SCHEMA_FILE} is out of date; run \`bun run jive:cicd:build\` or \`${CLI_CMD_NAME} dev\``);
    }

    await runFs(writePackageJsonSchema({ rootDir: dir, schema: PackageJsonSchema }));
    const ok = await runFs(
      checkPackageJsonSchema({
        rootDir: dir,
        packageJsonSchemaRef: PACKAGE_SCHEMA_REF,
        schema: PackageJsonSchema,
        cliName: CLI_CMD_NAME,
      }),
    );
    expect(ok._tag).toBe("Success");
  });
});
