import { Effect, Option, Schema, SchemaIssue, pipe } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { gitBlobSha } from "../../common/git-blob";
import { appGithubPagesModules } from "../index";
import type { IStaticSiteHost, SiteAddress, SiteBlob, SitePublication } from "./interface";

/** The resource every action here is on, as `jive org <organization> on` names it. */
export const SITE_RESOURCE = "static-site-host.site";

const formatIssue = SchemaIssue.makeFormatterDefault();

const Blob = Schema.Struct({ path: Schema.String, sha: Schema.String });
const Missing = Schema.Struct({ status: Schema.Literal("missing") });
const PublishedFiles = Schema.Union([
  Schema.Struct({ status: Schema.Literal("found"), headSha: Schema.OptionFromNullOr(Schema.String), files: Schema.Array(Blob) }),
  Missing,
]);
const Staged = Schema.Union([Schema.Struct({ status: Schema.Literal("staged"), files: Schema.Array(Blob) }), Missing]);
const Published = Schema.Union([Schema.Struct({ status: Schema.Literal("published"), revision: Schema.String }), Missing]);
const Publication = Schema.Union([
  Schema.Struct({ status: Schema.Literal("building") }),
  Schema.Struct({ status: Schema.Literal("served") }),
  Schema.Struct({ status: Schema.Literal("failed"), reason: Schema.String }),
  Missing,
]);
/** `expectedHeadSha` as the connector takes it: null for a site with nothing published. */
const encodeExpectedHead = Schema.encodeSync(Schema.Struct({ expectedHeadSha: Schema.OptionFromNullOr(Schema.String) }));

const missingSite = ({ organization, site }: SiteAddress): string =>
  `${organization}'s static site host has no site ${site}: GitHub Pages isn't set up on it. The organization's deploy sets it up (sites.setup) for each site it declares`;

const base64Of = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");

export class StaticSiteHostImpl extends implementing(appGithubPagesModules.StaticSiteHost).uses(appGithubPagesModules.JiveCli) implements IStaticSiteHost {
  *publishedFiles(site: SiteAddress): EffectGen<{ readonly maybeHead: Option.Option<string>; readonly files: ReadonlyArray<SiteBlob> }, string> {
    const answer = yield* this.act({ site, action: "published-files", input: {}, schema: PublishedFiles });
    if (answer.status === "missing") return yield* Effect.fail(missingSite(site));
    return { maybeHead: answer.headSha, files: answer.files };
  }

  *stageFiles(site: SiteAddress, files: ReadonlyArray<{ readonly path: string; readonly bytes: Uint8Array }>): EffectGen<void, string> {
    const answer = yield* this.act({
      site,
      action: "stage-files",
      input: { files: files.map(({ path, bytes }) => ({ path, contentBase64: base64Of(bytes) })) },
      schema: Staged,
    });
    if (answer.status === "missing") return yield* Effect.fail(missingSite(site));
    const expected = files.map(({ path, bytes }) => ({ path, sha: gitBlobSha(bytes) }));
    if (JSON.stringify(answer.files) !== JSON.stringify(expected)) {
      return yield* Effect.fail(`${site.site}'s host answered other blobs for the files it staged than their bytes have; nothing was published`);
    }
  }

  *publish(
    site: SiteAddress,
    input: { readonly files: ReadonlyArray<SiteBlob>; readonly message: string; readonly maybeExpectedHead: Option.Option<string> },
  ): EffectGen<string, string> {
    const answer = yield* this.act({
      site,
      action: "publish",
      input: { files: input.files, message: input.message, ...encodeExpectedHead({ expectedHeadSha: input.maybeExpectedHead }) },
      schema: Published,
    });
    if (answer.status === "missing") return yield* Effect.fail(missingSite(site));
    return answer.revision;
  }

  *publication(site: SiteAddress, revision: string): EffectGen<SitePublication, string> {
    const answer = yield* this.act({ site, action: "publication", input: { revision }, schema: Publication });
    if (answer.status === "missing") return yield* Effect.fail(missingSite(site));
    return answer;
  }

  /** Runs one action on the site and decodes what it answered, failing on an answer of another shape. */
  private *act<S extends Schema.Top & { readonly DecodingServices: never }>(input: {
    readonly site: SiteAddress;
    readonly action: string;
    readonly input: object;
    readonly schema: S;
  }): EffectGen<S["Type"], string> {
    const answer = yield* this.dependencies.JiveCli.on({
      organization: input.site.organization,
      resource: SITE_RESOURCE,
      action: input.action,
      input: { id: input.site.site, ...input.input },
    });
    return yield* pipe(
      Schema.decodeUnknownEffect(input.schema)(answer),
      Effect.mapError((e) => `${SITE_RESOURCE} ${input.action} answered in a shape this abstract doesn't read: ${formatIssue(e.issue)}`),
    );
  }
}
