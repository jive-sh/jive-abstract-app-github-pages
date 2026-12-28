import { describe, expect, test } from "bun:test";
import { Effect, Layer, Option, pipe } from "effect";
import { effunct, type EffectGen } from "effective-modules";
import { gitBlobSha } from "../../common/git-blob";
import { AppGithubPagesModules, appGithubPagesModules } from "../index";
import { JiveCliImpl } from "../jive-cli/impl";
import type { OrganizationAction } from "../jive-cli/interface";
import { SITE_RESOURCE, StaticSiteHostImpl } from "./impl";
import type { IStaticSiteHost } from "./interface";

/** StaticSiteHostImpl against a recording of Jive's command line: what it asks the organization, and how it reads each answer. */

const site = { organization: "jive-sh", site: "jive-sh/docs" };
const index = new TextEncoder().encode("<h1>docs</h1>");
const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]);

function host<A>(answers: ReadonlyArray<unknown>, use: (host: IStaticSiteHost) => EffectGen<A, string>) {
  const asked: Array<OrganizationAction> = [];
  let remaining = answers;
  const layer = pipe(
    StaticSiteHostImpl.Layer,
    Layer.provide(
      JiveCliImpl.mockLayer({
        *on(action: OrganizationAction): EffectGen<unknown, string> {
          asked.push(action);
          const [answer, ...rest] = remaining;
          remaining = rest;
          return answer;
        },
      }),
    ),
  );
  return pipe(
    Effect.result(
      effunct(function* (): EffectGen<A, string, AppGithubPagesModules.StaticSiteHost> {
        return yield* use(yield* appGithubPagesModules.StaticSiteHost);
      })(),
    ),
    Effect.provide(layer),
    Effect.map((result) => ({ result, asked })),
    Effect.runPromise,
  );
}
const on = (action: string, input: object): OrganizationAction => ({
  organization: "jive-sh",
  resource: SITE_RESOURCE,
  action,
  input: { id: "jive-sh/docs", ...input },
});
const MISSING = expect.objectContaining({ _tag: "Failure", failure: expect.stringContaining("jive-sh's static site host has no site jive-sh/docs") });

describe("publishedFiles", () => {
  test("reads the head and files, and a null head as nothing published", async () => {
    const files = [{ path: "index.html", sha: gitBlobSha(index) }];
    const { result, asked } = await host([{ status: "found", headSha: "c".repeat(40), files }], (sites) => sites.publishedFiles(site));
    expect(result).toEqual(expect.objectContaining({ _tag: "Success", success: { maybeHead: Option.some("c".repeat(40)), files } }));
    expect(asked).toEqual([on("publishedFiles", {})]);
    const first = await host([{ status: "found", headSha: JSON.parse("null"), files: [] }], (sites) => sites.publishedFiles(site));
    expect(first.result).toEqual(expect.objectContaining({ _tag: "Success", success: { maybeHead: Option.none(), files: [] } }));
  });

  test("a site the host has no record of fails, naming the deploy that sets it up", async () => {
    expect((await host([{ status: "missing" }], (sites) => sites.publishedFiles(site))).result).toEqual(MISSING);
  });

  test("an answer of another shape fails, saying so", async () => {
    expect((await host([{ status: "found", headSha: 7 }], (sites) => sites.publishedFiles(site))).result).toEqual(
      expect.objectContaining({
        _tag: "Failure",
        failure: expect.stringContaining("static-site-host.site publishedFiles answered in a shape this abstract doesn't read"),
      }),
    );
  });
});

describe("stageFiles", () => {
  const files = [
    { path: "index.html", bytes: index },
    { path: "logo.png", bytes: png },
  ];
  const blobs = files.map(({ path, bytes }) => ({ path, sha: gitBlobSha(bytes) }));

  test("gives each file's bytes as base64, and checks the host answers each file's own blob", async () => {
    const { result, asked } = await host([{ status: "staged", files: blobs }], (sites) => sites.stageFiles(site, files));
    expect(result._tag).toBe("Success");
    expect(asked).toEqual([
      on("stageFiles", {
        files: [
          { path: "index.html", contentBase64: Buffer.from(index).toString("base64") },
          { path: "logo.png", contentBase64: Buffer.from(png).toString("base64") },
        ],
      }),
    ]);
  });

  test.each([
    { name: "another file's blob", files: [...blobs].reverse() },
    { name: "fewer files", files: blobs.slice(0, 1) },
  ])("an answer naming $name fails", async ({ files: answered }) => {
    expect((await host([{ status: "staged", files: answered }], (sites) => sites.stageFiles(site, files))).result).toEqual(
      expect.objectContaining({
        _tag: "Failure",
        failure: expect.stringContaining("answered other blobs for the files it staged"),
      }),
    );
  });

  test("a site the host has no record of fails", async () => {
    expect((await host([{ status: "missing" }], (sites) => sites.stageFiles(site, files))).result).toEqual(MISSING);
  });
});

describe("publish", () => {
  const files = [{ path: "index.html", sha: gitBlobSha(index) }];
  test.each([
    { name: "the head it read", maybeExpectedHead: Option.some("c".repeat(40)), expectedHeadSha: "c".repeat(40) },
    { name: "null when nothing was published", maybeExpectedHead: Option.none(), expectedHeadSha: JSON.parse("null") },
  ])("sends the manifest with $name, and answers the revision", async ({ maybeExpectedHead, expectedHeadSha }) => {
    const { result, asked } = await host([{ status: "published", revision: "d".repeat(40) }], (sites) =>
      sites.publish(site, { files, message: "Deploy", maybeExpectedHead }),
    );
    expect(result).toEqual(expect.objectContaining({ _tag: "Success", success: "d".repeat(40) }));
    expect(asked).toEqual([on("publish", { files, message: "Deploy", expectedHeadSha })]);
  });

  test("a site the host has no record of fails", async () => {
    expect(
      (await host([{ status: "missing" }], (sites) => sites.publish(site, { files, message: "Deploy", maybeExpectedHead: Option.none() }))).result,
    ).toEqual(MISSING);
  });
});

describe("publication", () => {
  test.each([{ answer: { status: "building" } }, { answer: { status: "served" } }, { answer: { status: "failed", reason: "Page build failed." } }])(
    "reads $answer.status",
    async ({ answer }) => {
      const { result, asked } = await host([answer], (sites) => sites.publication(site, "d".repeat(40)));
      expect(result).toEqual(expect.objectContaining({ _tag: "Success", success: answer }));
      expect(asked).toEqual([on("publication", { revision: "d".repeat(40) })]);
    },
  );

  test("a site the host has no record of fails", async () => {
    expect((await host([{ status: "missing" }], (sites) => sites.publication(site, "d".repeat(40)))).result).toEqual(MISSING);
  });
});
