import { Option, Schema } from "effect";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { FakeJiveState } from "./fake-jive";

/** A `jive` command in a folder of its own, which runs test/fake-jive.ts with a state file the test reads and sets. */
export interface FakeJiveOnPath {
  /** The folder holding `jive`, to put first on PATH. */
  readonly folder: string;
  /** The environment a process runs the fake with: PATH with `folder` first, and the state file. */
  readonly env: Readonly<Record<string, string>>;
  read(): FakeJiveState;
  write(state: FakeJiveState): void;
  remove(): void;
}

const decodeState = Schema.decodeUnknownSync(Schema.fromJsonString(FakeJiveState));
const encodeState = Schema.encodeSync(Schema.fromJsonString(FakeJiveState));

export const emptySite: FakeJiveState = { headSha: Option.none(), files: [], blobs: [], zones: [], recordSets: [], publications: [], refusals: {}, calls: [] };

export function fakeJiveOnPath(state: FakeJiveState = emptySite): FakeJiveOnPath {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "fake-jive-")));
  const stateFile = join(folder, "state.json");
  const script = resolve(import.meta.dir, "fake-jive.ts");
  writeFileSync(join(folder, "jive"), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  chmodSync(join(folder, "jive"), 0o755);
  writeFileSync(stateFile, encodeState(state));
  return {
    folder,
    env: { PATH: `${folder}:${Option.getOrElse(Option.fromUndefinedOr(process.env["PATH"]), () => "")}`, FAKE_JIVE_STATE: stateFile },
    read: () => decodeState(readFileSync(stateFile, "utf8")),
    write: (next) => writeFileSync(stateFile, encodeState(next)),
    remove: () => rmSync(folder, { recursive: true, force: true }),
  };
}
