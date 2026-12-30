import { Effect, FileSystem, Formatter, JsonSchema, Option, Predicate, Schema, Struct, pipe } from "effect";
import { GENERATED_PACKAGE_JSON_FIELDS } from "jive-abstract-library";
import { resolve } from "node:path";

/** The generated JSON Schema written beside a consuming package's `package.json`. */
export const PACKAGE_SCHEMA_FILE = "package.schema.json";

/** The `$schema` value every consuming package's `package.json` must point to. */
export const PACKAGE_SCHEMA_REF = `./${PACKAGE_SCHEMA_FILE}`;

function withMetaSchema(schema: JsonSchema.JsonSchema): JsonSchema.JsonSchema {
  return { $schema: JsonSchema.META_SCHEMA_URI_DRAFT_07, ...schema };
}

/** A real package.json carries many fields this abstract does not model; they must not be errors. */
function allowAdditionalProperties(schema: JsonSchema.JsonSchema): JsonSchema.JsonSchema {
  return { ...schema, additionalProperties: true };
}

/**
 * Effect renders a `never`-typed field as `{}`, which accepts anything — correct for its own
 * decoder, useless in an editor. Draft-07's boolean `false` schema is what actually rejects the key.
 */
function banGeneratedFields(schema: JsonSchema.JsonSchema): JsonSchema.JsonSchema {
  if (!Predicate.isObject(schema["properties"])) return schema;
  return { ...schema, properties: { ...schema["properties"], ...Struct.Record(GENERATED_PACKAGE_JSON_FIELDS, false) } };
}

/**
 * Effect emits a single-element `items` tuple plus a matching `additionalItems` for homogeneous
 * arrays; draft-07 consumers expect the simpler single-schema `items` form.
 */
function normalizeArrays(schema: JsonSchema.JsonSchema): JsonSchema.JsonSchema {
  const normalized: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(schema)) {
    normalized[key] = normalizeNode(child);
  }

  const items = normalized["items"];
  const additionalItems = normalized["additionalItems"];
  if (
    normalized["type"] === "array" &&
    Array.isArray(items) &&
    items.length === 1 &&
    "additionalItems" in normalized &&
    JSON.stringify(items[0]) === JSON.stringify(additionalItems)
  ) {
    normalized["items"] = items[0];
    delete normalized["additionalItems"];
  }

  return normalized;
}

function normalizeNode(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeNode);
  return Predicate.isObject(value) ? normalizeArrays(value) : value;
}

/**
 * Renders `schema` to the exact draft-07 `package.schema.json` text that `jive-abstract-library`'s
 * dev server writes, so `build`, `audit`, `create`, and `dev` always agree byte-for-byte.
 */
export function renderPackageJsonSchema(schema: Schema.Top): string {
  const document = JsonSchema.toDocumentDraft07(Schema.toJsonSchemaDocument(schema));
  const rendered = banGeneratedFields(
    allowAdditionalProperties(
      withMetaSchema(
        normalizeArrays({
          ...document.schema,
          ...(Object.keys(document.definitions).length === 0 ? {} : { definitions: document.definitions }),
        }),
      ),
    ),
  );
  return `${Formatter.formatJson(rendered, { space: 2 })}\n`;
}

/** Writes `package.schema.json` under `rootDir` when missing or stale; returns true if the file changed. */
export function writePackageJsonSchema(input: {
  readonly rootDir: string;
  readonly schema: Schema.Top;
}): Effect.Effect<boolean, string, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const schemaPath = resolve(input.rootDir, PACKAGE_SCHEMA_FILE);
    const rendered = renderPackageJsonSchema(input.schema);
    const maybeExisting = yield* pipe(
      fs.readFileString(schemaPath),
      Effect.map(Option.some),
      Effect.catchIf(
        (e) => e.reason._tag === "NotFound",
        () => Effect.succeed(Option.none<string>()),
      ),
      Effect.mapError((e) => `Cannot read ${PACKAGE_SCHEMA_FILE}: ${e.message}`),
    );
    if (Option.contains(maybeExisting, rendered)) return false;
    yield* pipe(
      fs.writeFileString(schemaPath, rendered),
      Effect.mapError((e) => `Cannot write ${PACKAGE_SCHEMA_FILE}: ${e.message}`),
    );
    return true;
  });
}

/**
 * Verifies that `package.json` points `$schema` at `./package.schema.json` and that `package.schema.json`
 * exists on disk and matches the current generated schema.
 */
export function checkPackageJsonSchema(input: {
  readonly rootDir: string;
  readonly packageJsonSchemaRef: string;
  readonly schema: Schema.Top;
  readonly cliName: string;
}): Effect.Effect<void, string, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    if (input.packageJsonSchemaRef !== PACKAGE_SCHEMA_REF) {
      return yield* Effect.fail(
        `package.json must set "$schema": "${PACKAGE_SCHEMA_REF}" (found ${JSON.stringify(input.packageJsonSchemaRef)}); update package.json or run \`${input.cliName} dev\` and \`bun run jive:cicd:build\``,
      );
    }
    const fs = yield* FileSystem.FileSystem;
    const schemaPath = resolve(input.rootDir, PACKAGE_SCHEMA_FILE);
    const maybeExisting = yield* pipe(
      fs.readFileString(schemaPath),
      Effect.map(Option.some),
      Effect.catchIf(
        (e) => e.reason._tag === "NotFound",
        () => Effect.succeed(Option.none<string>()),
      ),
      Effect.mapError((e) => `Cannot read ${PACKAGE_SCHEMA_FILE}: ${e.message}`),
    );
    if (Option.isNone(maybeExisting)) {
      return yield* Effect.fail(`${PACKAGE_SCHEMA_FILE} is missing; run \`bun run jive:cicd:build\` or \`${input.cliName} dev\` to generate it`);
    }
    const expected = renderPackageJsonSchema(input.schema);
    if (maybeExisting.value !== expected) {
      return yield* Effect.fail(`${PACKAGE_SCHEMA_FILE} is out of date; run \`bun run jive:cicd:build\` or \`${input.cliName} dev\` to regenerate it`);
    }
  });
}
