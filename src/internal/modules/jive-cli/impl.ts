import { Effect, FileSystem, Option, Schema, pipe } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { OSPlatform, SPAWN_PROCESS_DEFAULTS } from "jive-abstract-library";
import { join } from "node:path";
import { appGithubPagesModules } from "../index";
import type { IJiveCli, OrganizationAction } from "./interface";

/**
 * The release of Jive's command line a job runs when it has no `jive` of its own, as the shared pipeline's telemetry
 * does (`bunx @jive-sh/jive`): its `org <organization> on` signs in as the job with the job's ID token. A build agent
 * runs it without registering its daemon (`CI` is set).
 */
export const JIVE_CLI_PACKAGE = "@jive-sh/jive@0.37.0";
/** How long one action may take before the deploy stops waiting for it. */
export const JIVE_CLI_TIMEOUT_MS = 10 * 60 * 1000;
/** The most of what the command printed on stderr that a failure quotes, from its end. */
const QUOTED_STDERR = 2000;

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

export class JiveCliImpl extends implementing(appGithubPagesModules.JiveCli).uses(OSPlatform, FileSystem.FileSystem) implements IJiveCli {
  *on(action: OrganizationAction): EffectGen<unknown, string> {
    const { OSPlatform: os } = this.dependencies;
    const fs = this.getDependency(FileSystem.FileSystem);
    const command = `jive org ${action.organization} on ${action.resource} ${action.action}`;
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const folder = yield* pipe(
          fs.makeTempDirectoryScoped({ prefix: "jive-app-github-pages-" }),
          Effect.mapError((e) => `Cannot make a folder for ${command}'s input: ${e.message}`),
        );
        const inputFile = join(folder, "input.json");
        yield* pipe(
          fs.writeFileString(inputFile, JSON.stringify(action.input)),
          Effect.mapError((e) => `Cannot write ${command}'s input: ${e.message}`),
        );
        const args = ["org", action.organization, "on", action.resource, action.action, "--input", `@${inputFile}`];
        // A `jive` the job has is the one it signed in with; else the pinned release, as the pipeline's telemetry runs it.
        const maybeJive = yield* os.findExecutable("jive");
        const { exitCode, stdout, stderr } = yield* os.spawnProcess({
          ...SPAWN_PROCESS_DEFAULTS,
          ...Option.match(maybeJive, {
            onNone: () => ({ command: "bun", args: ["x", JIVE_CLI_PACKAGE, ...args] }),
            onSome: (jive) => ({ command: jive, args }),
          }),
          maybeTimeoutMs: Option.some(JIVE_CLI_TIMEOUT_MS),
        });
        if (exitCode !== 0) {
          const said = stderr.trim();
          return yield* Effect.fail(
            `${command} exited with code ${exitCode}${said === "" ? " and said nothing" : `: ${said.length > QUOTED_STDERR ? `…${said.slice(-QUOTED_STDERR)}` : said}`}`,
          );
        }
        return yield* pipe(
          decodeJson(stdout),
          Effect.mapError(() => `${command} printed something other than JSON on stdout`),
        );
      }),
    );
  }
}
