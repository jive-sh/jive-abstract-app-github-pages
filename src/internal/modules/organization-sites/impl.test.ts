import { describe, expect, test as buntest } from "bun:test";
import { Array, Effect, Layer, Option, Redacted, pipe } from "effect";
import { effunct, type EffectGen } from "effective-modules";
import { OSPlatform, OSPlatformImpl } from "jive-abstract-library";
import { AppGithubPagesModules, appGithubPagesModules } from "../index";
import { type CliRunRequest, type CliRunner, buildJiveOrgCommand, makeOrganizationSitesLayer } from "./impl";
import type { IOrganizationSites } from "./interface";

function test(name: string, body: () => EffectGen<void, unknown, never>) {
  buntest(name, async () => {
    await Effect.runPromise(effunct(body)());
  });
}

const REVISION = "c0ffee0000000000000000000000000000000000";
const DEPLOY_KEY = "-----BEGIN OPENSSH PRIVATE KEY-----\nTEST_KEY_BODY_1234567890\n-----END OPENSSH PRIVATE KEY-----\n";
const EXPIRES_AT = 1798304547817;

function runWith(input: { readonly runner: CliRunner; readonly maybeJiveBin: Option.Option<string> }) {
  const { maybeJiveBin } = input;
  const osLayer = Layer.effect(
    OSPlatform,
    Effect.gen(function* () {
      const real = yield* OSPlatform;
      return Object.assign(Object.create(real), {
        *readEnv(name: string) {
          return name === "JIVE_BIN" ? maybeJiveBin : Option.none();
        },
      });
    }),
  ).pipe(Layer.provide(OSPlatformImpl.Layer));

  const layer = pipe(makeOrganizationSitesLayer(input.runner), Layer.provide(osLayer));
  return <A>(body: (sites: IOrganizationSites) => EffectGen<A, string>) =>
    pipe(
      Effect.result(
        effunct(function* (): EffectGen<A, string, AppGithubPagesModules.OrganizationSites> {
          return yield* body(yield* appGithubPagesModules.OrganizationSites);
        })(),
      ),
      Effect.provide(layer),
    );
}

const failsWith = (failure: string) => expect.objectContaining({ _tag: "Failure", failure });

describe("OrganizationSitesImpl via jive org CLIs", () => {
  test("buildJiveOrgCommand uses JIVE_BIN when set or falls back to bunx @jive-sh/jive", function* () {
    expect(buildJiveOrgCommand({ maybeJiveBin: Option.none(), args: ["jive-sh", "issue", "static-site-host.site", "publish"] })).toEqual([
      "bunx",
      "@jive-sh/jive",
      "org",
      "jive-sh",
      "issue",
      "static-site-host.site",
      "publish",
    ]);
    expect(buildJiveOrgCommand({ maybeJiveBin: Option.some("/opt/jive"), args: ["jive-sh", "on", "static-site-host.site", "publication"] })).toEqual([
      "/opt/jive",
      "org",
      "jive-sh",
      "on",
      "static-site-host.site",
      "publication",
    ]);
  });

  test("issueDeployKey invokes jive org <org> issue static-site-host.site publish --instance <repo> directly", function* () {
    const calls: Array<CliRunRequest> = [];
    const run = runWith({
      maybeJiveBin: Option.some("/opt/jive"),
      runner: async (request) => {
        calls.push(request);
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            status: "issued",
            connection: "github:conn-1",
            ref: "github.default",
            variables: {
              GITHUB_PAGES_DEPLOY_KEY: DEPLOY_KEY,
              GITHUB_PAGES_REPOSITORY: "jive-sh/docs",
              GITHUB_PAGES_BRANCH: "gh-pages",
            },
            expiresAt: EXPIRES_AT,
          }),
          stderr: "",
          timedOut: false,
        };
      },
    });
    const result = yield* run((sites) => sites.issueDeployKey({ organization: "jive-sh", repository: "Jive-Sh/Docs" }));
    if (result._tag !== "Success") throw new Error(result.failure);
    expect(result.success).toEqual({
      connection: "github:conn-1",
      maybeConnectorRef: Option.some("github.default"),
      deployKey: Redacted.make(DEPLOY_KEY),
      repository: "jive-sh/docs",
      branch: "gh-pages",
      expiresAt: EXPIRES_AT,
    });
    expect(Redacted.value(result.success.deployKey)).toBe(DEPLOY_KEY);
    expect(calls.map((c) => c.command)).toEqual([["/opt/jive", "org", "jive-sh", "issue", "static-site-host.site", "publish", "--instance", "Jive-Sh/Docs"]]);
  });

  test("issueDeployKey rejects mismatched repository or unsafe branch without leaking the private key", function* () {
    for (const variables of [
      { GITHUB_PAGES_DEPLOY_KEY: DEPLOY_KEY, GITHUB_PAGES_REPOSITORY: "jive-sh/other", GITHUB_PAGES_BRANCH: "gh-pages" },
      { GITHUB_PAGES_DEPLOY_KEY: DEPLOY_KEY, GITHUB_PAGES_REPOSITORY: "-evil/docs", GITHUB_PAGES_BRANCH: "gh-pages" },
      { GITHUB_PAGES_DEPLOY_KEY: DEPLOY_KEY, GITHUB_PAGES_REPOSITORY: "jive-sh/docs", GITHUB_PAGES_BRANCH: "main" },
      { GITHUB_PAGES_DEPLOY_KEY: DEPLOY_KEY, GITHUB_PAGES_REPOSITORY: "jive-sh/docs", GITHUB_PAGES_BRANCH: "--delete" },
    ]) {
      const run = runWith({
        maybeJiveBin: Option.some("/opt/jive"),
        runner: async () => ({
          exitCode: 0,
          stdout: JSON.stringify({ status: "issued", connection: "github:conn-1", variables, expiresAt: EXPIRES_AT }),
          stderr: "",
          timedOut: false,
        }),
      });
      const result = yield* run((sites) => sites.issueDeployKey({ organization: "jive-sh", repository: "jive-sh/docs" }));
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure).not.toContain("TEST_KEY_BODY");
        expect(result.failure).not.toContain("BEGIN OPENSSH PRIVATE KEY");
      }
    }
  });

  test("issueDeployKey reports CLI refusals and malformed output cleanly without leaking keys", function* () {
    const refused = yield* runWith({
      maybeJiveBin: Option.some("/opt/jive"),
      runner: async () => ({ exitCode: 1, stdout: "", stderr: "no grant on static-site-host.site", timedOut: false }),
    })((sites) => sites.issueDeployKey({ organization: "jive-sh", repository: "jive-sh/docs" }));
    expect(refused).toEqual(failsWith("jive-sh's server refused issuing a GitHub Pages deploy key: no grant on static-site-host.site"));

    const malformed = yield* runWith({
      maybeJiveBin: Option.some("/opt/jive"),
      runner: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ status: "issued", variables: { GITHUB_PAGES_DEPLOY_KEY: DEPLOY_KEY } }),
        stderr: "",
        timedOut: false,
      }),
    })((sites) => sites.issueDeployKey({ organization: "jive-sh", repository: "jive-sh/docs" }));
    expect(malformed).toEqual(failsWith("jive org jive-sh issue answered in a shape this abstract doesn't read"));
    if (malformed._tag === "Failure") expect(malformed.failure).not.toContain("TEST_KEY_BODY");
  });

  test("publication invokes jive org <org> on static-site-host.site publication and decodes status", function* () {
    const calls: Array<CliRunRequest> = [];
    for (const answer of [{ status: "building" }, { status: "served" }, { status: "failed", reason: "Page build failed." }] as const) {
      const result = yield* runWith({
        maybeJiveBin: Option.some("/opt/jive"),
        runner: async (request) => {
          calls.push(request);
          return { exitCode: 0, stdout: JSON.stringify(answer), stderr: "", timedOut: false };
        },
      })((sites) =>
        sites.publication({
          organization: "jive-sh",
          maybeConnectorRef: Option.some("github.default"),
          repository: "jive-sh/docs",
          revision: REVISION,
        }),
      );
      expect(result).toEqual(expect.objectContaining({ _tag: "Success", success: answer }));
    }
    expect(Option.map(Array.head(calls), (call) => call.command)).toEqual(
      Option.some([
        "/opt/jive",
        "org",
        "jive-sh",
        "on",
        "static-site-host.site",
        "publication",
        "--connector",
        "github.default",
        "--id",
        "jive-sh/docs",
        "--revision",
        REVISION,
      ]),
    );

    const missing = yield* runWith({
      maybeJiveBin: Option.some("/opt/jive"),
      runner: async () => ({ exitCode: 0, stdout: JSON.stringify({ status: "missing" }), stderr: "", timedOut: false }),
    })((sites) =>
      sites.publication({
        organization: "jive-sh",
        maybeConnectorRef: Option.none(),
        repository: "jive-sh/docs",
        revision: REVISION,
      }),
    );
    expect(missing).toEqual(failsWith("jive-sh's server reports no GitHub Pages site for jive-sh/docs"));
  });
});
