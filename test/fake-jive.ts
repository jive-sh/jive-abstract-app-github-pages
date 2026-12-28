import { Array as Arr, Equal, Option, Record, Schema } from "effect";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

/**
 * Jive's command line as a deploy job runs it, `jive org <organization> on static-site-host.site <action> --input @<file>`,
 * standing in for the organization's server and its GitHub connector: it keeps a site's published files and the blobs
 * staged for it in the JSON file `FAKE_JIVE_STATE` names, records each call there, and answers as the connector does.
 * Run as `bun fake-jive.ts <arguments>` by a `jive` a test writes (test/fake-jive-on-path.ts).
 */

const Blob = Schema.Struct({ path: Schema.String, sha: Schema.String });
export const FakeJiveState = Schema.Struct({
  headSha: Schema.OptionFromNullOr(Schema.String),
  files: Schema.Array(Blob),
  blobs: Schema.Array(Schema.String),
  /** What `publication` answers, in turn; its last answer stays. */
  publications: Schema.Array(Schema.Unknown),
  /** The actions refused, each with what the command prints on stderr. */
  refusals: Schema.Record(Schema.String, Schema.String),
  calls: Schema.Array(Schema.Struct({ args: Schema.Array(Schema.String), input: Schema.Unknown })),
});
export type FakeJiveState = typeof FakeJiveState.Type;
const decodeState = Schema.decodeUnknownSync(Schema.fromJsonString(FakeJiveState));
const encodeState = Schema.encodeSync(Schema.fromJsonString(FakeJiveState));

/** The only command line this fake answers: one action on a site, its input in a file. */
const decodeArguments = Schema.decodeUnknownOption(
  Schema.Tuple([
    Schema.Literal("org"),
    Schema.String,
    Schema.Literal("on"),
    Schema.Literal("static-site-host.site"),
    Schema.String,
    Schema.Literal("--input"),
    Schema.String,
  ]),
);
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const decodeStage = Schema.decodeUnknownSync(
  Schema.Struct({ id: Schema.String, files: Schema.Array(Schema.Struct({ path: Schema.String, contentBase64: Schema.String })) }),
);
const decodePublish = Schema.decodeUnknownSync(
  Schema.Struct({ id: Schema.String, files: Schema.Array(Blob), message: Schema.String, expectedHeadSha: Schema.OptionFromNullOr(Schema.String) }),
);
const encodeFound = Schema.encodeSync(
  Schema.Struct({ status: Schema.Literal("found"), headSha: Schema.OptionFromNullOr(Schema.String), files: Schema.Array(Blob) }),
);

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
  const [, , , , action, , inputSource] = maybeArguments.value;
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
  const maybeRefusal = Record.get(state.refusals, action);
  if (Option.isSome(maybeRefusal)) return refuse(maybeRefusal.value);
  switch (action) {
    case "publishedFiles":
      return answer(encodeFound({ status: "found", headSha: state.headSha, files: state.files }));
    case "stageFiles": {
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
