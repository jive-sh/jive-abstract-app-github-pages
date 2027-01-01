import { Array as Arr, Equal, Option, Record, Schema } from "effect";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

/**
 * Jive's command line as a deploy job runs it, `jive org <organization> on <resource> <action> --input @<file>`,
 * standing in for the organization's server and its connectors: it keeps a site's published files, staged blobs,
 * and DNS zones/record sets in the JSON file `FAKE_JIVE_STATE` names, records each call there, and answers as the
 * connectors do. Run as `bun fake-jive.ts <arguments>` by a `jive` a test writes (test/fake-jive-on-path.ts).
 */

const Blob = Schema.Struct({ path: Schema.String, sha: Schema.String });
const FakeZone = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  nameServers: Schema.Array(Schema.String),
});
const FakeDnsRecordSet = Schema.Struct({
  id: Schema.String,
  zone: Schema.String,
  name: Schema.String,
  type: Schema.String,
  values: Schema.Array(Schema.String),
  ttlSeconds: Schema.OptionFromNullOr(Schema.Number),
});
export const FakeJiveState = Schema.Struct({
  headSha: Schema.OptionFromNullOr(Schema.String),
  files: Schema.Array(Blob),
  blobs: Schema.Array(Schema.String),
  zones: Schema.Array(FakeZone),
  recordSets: Schema.Array(FakeDnsRecordSet),
  /** What `publication` answers, in turn; its last answer stays. */
  publications: Schema.Array(Schema.Unknown),
  /** The actions refused (keyed by `<resource>:<action>:<id>`, `<resource>:<action>`, or `<action>`), each with stderr text. */
  refusals: Schema.Record(Schema.String, Schema.String),
  calls: Schema.Array(Schema.Struct({ args: Schema.Array(Schema.String), input: Schema.Unknown })),
});
export type FakeJiveState = typeof FakeJiveState.Type;
const decodeState = Schema.decodeUnknownSync(Schema.fromJsonString(FakeJiveState));
const encodeState = Schema.encodeSync(Schema.fromJsonString(FakeJiveState));

/** The only command line this fake answers: one action on a site or domain-host resource, its input in a file. */
const decodeArguments = Schema.decodeUnknownOption(
  Schema.Tuple([
    Schema.Literal("org"),
    Schema.String,
    Schema.Literal("on"),
    Schema.Literals(["static-site-host.site", "domain-host.zone", "domain-host.record-set"]),
    Schema.String,
    Schema.Literal("--input"),
    Schema.String,
  ]),
);
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const decodeIdInput = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }));
const decodeStage = Schema.decodeUnknownSync(
  Schema.Struct({ id: Schema.String, files: Schema.Array(Schema.Struct({ path: Schema.String, contentBase64: Schema.String })) }),
);
const decodePublish = Schema.decodeUnknownSync(
  Schema.Struct({ id: Schema.String, files: Schema.Array(Blob), message: Schema.String, expectedHeadSha: Schema.OptionFromNullOr(Schema.String) }),
);
const decodeRecordSetCreate = Schema.decodeUnknownSync(
  Schema.Struct({ spec: Schema.Struct({ zone: Schema.String, name: Schema.String, type: Schema.String, values: Schema.Array(Schema.String) }) }),
);
const decodeRecordSetUpdate = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String, changes: Schema.Struct({ values: Schema.Array(Schema.String) }) }));
const encodeFound = Schema.encodeSync(
  Schema.Struct({ status: Schema.Literal("found"), headSha: Schema.OptionFromNullOr(Schema.String), files: Schema.Array(Blob) }),
);
const encodeDnsRecordSet = Schema.encodeSync(FakeDnsRecordSet);

const gitBlobSha = (bytes: Uint8Array): string => createHash("sha1").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex");

function main(): number {
  const stateFile = Option.getOrThrow(Option.fromUndefinedOr(process.env["FAKE_JIVE_STATE"]));
  const state = decodeState(readFileSync(stateFile, "utf8"));
  const args = process.argv.slice(2);
  const maybeArguments = decodeArguments(args);
  if (Option.isNone(maybeArguments)) {
    process.stderr.write(`fake jive: unexpected arguments ${JSON.stringify(args)}\n`);
    return 2;
  }
  const [, , , resource, action, , inputSource] = maybeArguments.value;
  const input = decodeJson(readFileSync(inputSource.replace(/^@/, ""), "utf8"));
  const save = (next: FakeJiveState) => writeFileSync(stateFile, encodeState({ ...next, calls: [...state.calls, { args, input }] }));
  const refuse = (reason: string) => {
    save(state);
    process.stderr.write(`${reason}\n`);
    return 1;
  };
  const answer = (value: unknown, next: FakeJiveState = state) => {
    save(next);
    process.stdout.write(`${JSON.stringify(value)}\n`);
    return 0;
  };
  const maybeInputId = Option.orElse(
    Option.map(Schema.decodeUnknownOption(Schema.Struct({ id: Schema.String }))(input), ({ id }) => id),
    () =>
      Option.map(
        Schema.decodeUnknownOption(Schema.Struct({ spec: Schema.Struct({ zone: Schema.String, name: Schema.String, type: Schema.String }) }))(input),
        ({ spec }) => `${spec.zone.toLowerCase()}/${spec.name.toLowerCase()}/${spec.type.toLowerCase()}`,
      ),
  );
  const maybeRefusal = Option.orElse(
    Option.flatMap(maybeInputId, (id) => Record.get(state.refusals, `${resource}:${action}:${id}`)),
    () => Option.orElse(Record.get(state.refusals, `${resource}:${action}`), () => Record.get(state.refusals, action)),
  );
  if (Option.isSome(maybeRefusal)) return refuse(maybeRefusal.value);

  if (resource === "domain-host.zone") {
    if (action !== "get") return refuse(`fake jive: no action ${resource} ${action}`);
    const { id } = decodeIdInput(input);
    const maybeZone = Arr.findFirst(state.zones, (zone) => zone.name.toLowerCase() === id.toLowerCase());
    return Option.match(maybeZone, {
      onNone: () => answer({ status: "missing" }),
      onSome: (zone) => answer({ status: "found", resource: zone }),
    });
  }

  if (resource === "domain-host.record-set") {
    switch (action) {
      case "get": {
        const { id } = decodeIdInput(input);
        const maybeRecordSet = Arr.findFirst(state.recordSets, (recordSet) => recordSet.id.toLowerCase() === id.toLowerCase());
        return Option.match(maybeRecordSet, {
          onNone: () => answer({ status: "missing" }),
          onSome: (recordSet) => answer({ status: "found", resource: encodeDnsRecordSet(recordSet) }),
        });
      }
      case "create": {
        const { spec } = decodeRecordSetCreate(input);
        const id = `${spec.zone.toLowerCase()}/${spec.name.toLowerCase()}/${spec.type.toLowerCase()}`;
        const upperType = spec.type.toUpperCase();
        const maybeConflict = Arr.findFirst(
          state.recordSets,
          (existing) =>
            existing.zone.toLowerCase() === spec.zone.toLowerCase() &&
            existing.name.toLowerCase() === spec.name.toLowerCase() &&
            (existing.type.toUpperCase() === upperType || upperType === "CNAME" || existing.type.toUpperCase() === "CNAME"),
        );
        if (Option.isSome(maybeConflict)) {
          return refuse(`Conflicting ${maybeConflict.value.type} record set "${maybeConflict.value.id}" already exists`);
        }
        const created: (typeof FakeDnsRecordSet)["Type"] = {
          id,
          zone: spec.zone,
          name: spec.name,
          type: upperType,
          values: spec.values,
          ttlSeconds: Option.none(),
        };
        return answer({ status: "ready", resource: encodeDnsRecordSet(created) }, { ...state, recordSets: [...state.recordSets, created] });
      }
      case "update": {
        const { id, changes } = decodeRecordSetUpdate(input);
        const maybeExisting = Arr.findFirst(state.recordSets, (recordSet) => recordSet.id.toLowerCase() === id.toLowerCase());
        if (Option.isNone(maybeExisting)) return answer({ status: "missing" });
        const updated: (typeof FakeDnsRecordSet)["Type"] = { ...maybeExisting.value, values: changes.values };
        const recordSets = state.recordSets.map((recordSet) => (recordSet.id.toLowerCase() === id.toLowerCase() ? updated : recordSet));
        return answer({ status: "ready", resource: encodeDnsRecordSet(updated) }, { ...state, recordSets });
      }
      default:
        return refuse(`fake jive: no action ${resource} ${action}`);
    }
  }

  switch (action) {
    case "published-files":
      return answer(encodeFound({ status: "found", headSha: state.headSha, files: state.files }));
    case "stage-files": {
      const staged = decodeStage(input).files.map(({ path, contentBase64 }) => ({
        path,
        sha: gitBlobSha(new Uint8Array(Buffer.from(contentBase64, "base64"))),
      }));
      return answer({ status: "staged", files: staged }, { ...state, blobs: [...state.blobs, ...staged.map(({ sha }) => sha)] });
    }
    case "publish": {
      const { files, expectedHeadSha } = decodePublish(input);
      if (!Equal.equals(expectedHeadSha, state.headSha)) return refuse("gh-pages moved while this deploy ran");
      const has = new Set([...state.blobs, ...state.files.map(({ sha }) => sha)]);
      const maybeUnstaged = Arr.findFirst(files, ({ sha }) => !has.has(sha));
      if (Option.isSome(maybeUnstaged)) return refuse(`GitHub has no blob of ${maybeUnstaged.value.path}; stage it first`);
      const revision = gitBlobSha(new TextEncoder().encode(JSON.stringify(files)));
      return answer({ status: "published", revision }, { ...state, headSha: Option.some(revision), files });
    }
    case "publication": {
      const first = Option.getOrElse(Arr.head(state.publications), (): unknown => ({ status: "served" }));
      const rest = Arr.drop(state.publications, 1);
      return answer(first, { ...state, publications: rest.length > 0 ? rest : [first] });
    }
    default:
      return refuse(`fake jive: no action ${action}`);
  }
}

if (import.meta.main) process.exit(main());
