import { Effect, Layer, Option, Redacted, Schema, pipe } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { OSPlatform, currentEnvironment } from "jive-abstract-library";
import { appGithubPagesModules } from "../index";
import { validatePagesBranch, validatePagesRepository } from "../pages-branch-publisher/validation";
import type { IOrganizationSites, PagesDeployGrant, SitePublication } from "./interface";

export const STATIC_SITE_TARGET = "static-site-host.site";
export const SITE_PUBLISH_PERMISSION = "publish";
export const PUBLICATION_ACTION = "publication";
export const DEFAULT_CLI_TIMEOUT_MS = 60_000;

export interface CliRunRequest {
  readonly command: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
}

export interface CliRunResponse {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

export type CliRunner = (request: CliRunRequest) => Promise<CliRunResponse>;

export function buildJiveOrgCommand(input: { readonly maybeJiveBin: Option.Option<string>; readonly args: ReadonlyArray<string> }): ReadonlyArray<string> {
  return [...Option.match(input.maybeJiveBin, { onNone: () => ["bunx", "@jive-sh/jive"], onSome: (bin) => [bin] }), "org", ...input.args];
}

async function runCli(request: CliRunRequest): Promise<CliRunResponse> {
  const child = Bun.spawn([...request.command], {
    env: { ...request.env, CI: "true" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      child.kill("SIGKILL");
    } catch {
      // Process already exited.
    }
  }, request.timeoutMs);
  try {
    const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { exitCode, stdout, stderr, timedOut };
  } finally {
    clearTimeout(timer);
  }
}

const IssueOutput = Schema.fromJsonString(
  Schema.Struct({
    status: Schema.Literal("issued"),
    connection: Schema.NonEmptyString,
    ref: Schema.OptionFromOptionalKey(Schema.NonEmptyString),
    variables: Schema.Struct({
      GITHUB_PAGES_DEPLOY_KEY: Schema.NonEmptyString,
      GITHUB_PAGES_REPOSITORY: Schema.NonEmptyString,
      GITHUB_PAGES_BRANCH: Schema.NonEmptyString,
    }),
    expiresAt: Schema.Finite,
  }),
);

const PublicationOutput = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ status: Schema.Literal("building") }),
    Schema.Struct({ status: Schema.Literal("served") }),
    Schema.Struct({ status: Schema.Literal("failed"), reason: Schema.String }),
    Schema.Struct({ status: Schema.Literal("missing") }),
    Schema.Struct({ status: Schema.Literal("refused"), reason: Schema.String }),
  ]),
);

const nonEmpty = (maybeValue: Option.Option<string>): Option.Option<string> =>
  pipe(
    maybeValue,
    Option.map((value) => value.trim()),
    Option.filter((value) => value !== ""),
  );

function makeOrganizationSites(runner: CliRunner, timeoutMs = DEFAULT_CLI_TIMEOUT_MS) {
  return class OrganizationSitesWithRunner extends implementing(appGithubPagesModules.OrganizationSites).uses(OSPlatform) implements IOrganizationSites {
    *issueDeployKey(input: { readonly organization: string; readonly repository: string }): EffectGen<PagesDeployGrant, string> {
      const expectedRepository = yield* Effect.fromResult(validatePagesRepository(input.repository));
      const stdout = yield* this.runJiveOrg({
        organization: input.organization,
        doing: "issuing a GitHub Pages deploy key",
        args: [input.organization, "issue", STATIC_SITE_TARGET, SITE_PUBLISH_PERMISSION, "--instance", expectedRepository],
      });
      const parsed = Schema.decodeUnknownOption(IssueOutput)(stdout.trim());
      if (Option.isNone(parsed)) {
        return yield* Effect.fail(`jive org ${input.organization} issue answered in a shape this abstract doesn't read`);
      }
      const issued = parsed.value;
      const deployKey = Redacted.make(issued.variables.GITHUB_PAGES_DEPLOY_KEY);
      const issuedRepository = yield* Effect.fromResult(validatePagesRepository(issued.variables.GITHUB_PAGES_REPOSITORY));
      if (issuedRepository.toLowerCase() !== expectedRepository.toLowerCase()) {
        return yield* Effect.fail(`${input.organization}'s server issued a deploy key for "${issuedRepository}", not "${expectedRepository}"`);
      }
      const branch = yield* Effect.fromResult(
        validatePagesBranch({
          branch: issued.variables.GITHUB_PAGES_BRANCH,
          maybeSourceBranch: Option.none(),
        }),
      );
      return {
        connection: issued.connection,
        maybeConnectorRef: issued.ref,
        deployKey,
        repository: issuedRepository,
        branch,
        expiresAt: issued.expiresAt,
      };
    }

    *publication(input: {
      readonly organization: string;
      readonly maybeConnectorRef: Option.Option<string>;
      readonly repository: string;
      readonly revision: string;
    }): EffectGen<SitePublication, string> {
      const connectorArgs = Option.match(input.maybeConnectorRef, {
        onNone: () => [],
        onSome: (ref) => ["--connector", ref],
      });
      const stdout = yield* this.runJiveOrg({
        organization: input.organization,
        doing: `whether GitHub Pages serves ${input.revision}`,
        args: [
          input.organization,
          "on",
          STATIC_SITE_TARGET,
          PUBLICATION_ACTION,
          ...connectorArgs,
          "--id",
          input.repository,
          "--revision",
          input.revision,
        ],
      });
      const parsed = Schema.decodeUnknownOption(PublicationOutput)(stdout.trim());
      if (Option.isNone(parsed)) {
        return yield* Effect.fail(`jive org ${input.organization} on ${STATIC_SITE_TARGET} ${PUBLICATION_ACTION} answered in a shape this abstract doesn't read`);
      }
      const publication = parsed.value;
      if (publication.status === "refused") {
        return yield* Effect.fail(`${input.organization}'s server refused whether GitHub Pages serves ${input.revision}: ${publication.reason}`);
      }
      if (publication.status === "missing") {
        return yield* Effect.fail(`${input.organization}'s server reports no GitHub Pages site for ${input.repository}`);
      }
      return publication;
    }

    private *runJiveOrg(input: { readonly organization: string; readonly doing: string; readonly args: ReadonlyArray<string> }): EffectGen<string, string> {
      const os = this.dependencies.OSPlatform;
      const maybeJiveBin = nonEmpty(yield* os.readEnv("JIVE_BIN"));
      const command = buildJiveOrgCommand({ maybeJiveBin, args: input.args });
      const env = currentEnvironment();
      const response = yield* Effect.tryPromise({
        try: () => runner({ command, env, timeoutMs }),
        catch: (error) => `Failed to invoke jive org while ${input.doing}: ${error instanceof Error ? error.message : String(error)}`,
      });
      if (response.timedOut) {
        return yield* Effect.fail(`jive org timed out after ${timeoutMs}ms while ${input.doing}`);
      }
      if (response.exitCode !== 0) {
        const detail = response.stderr.trim().replace(/\s+/g, " ");
        return yield* Effect.fail(
          detail !== ""
            ? `${input.organization}'s server refused ${input.doing}: ${detail}`
            : `jive org exited with status ${response.exitCode} while ${input.doing}`,
        );
      }
      return response.stdout;
    }
  };
}

export class OrganizationSitesImpl extends makeOrganizationSites(runCli) {}

export function makeOrganizationSitesLayer(runner: CliRunner, timeoutMs = DEFAULT_CLI_TIMEOUT_MS) {
  return makeOrganizationSites(runner, timeoutMs).Layer;
}
