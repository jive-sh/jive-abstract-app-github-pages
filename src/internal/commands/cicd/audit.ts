import { Effect, Option, type Layer } from "effect";
import { AuditBuildTargetMode, AuditPhaseTrigger, BaseAuditMode, defineAuditCommand, type AuditPhase } from "jive-abstract-library";
import { ABSTRACT_PACKAGE_NAME } from "../../common/constants";
import { layerLive } from "../../common/layer";
import { appGithubPagesModules } from "../../modules";
import { validateAppGithubPagesManifest } from "../../modules/package/impl";
import { ABSTRACT_KEY, PackageJsonSchema, SITE_OUTPUT_DIR } from "../../public/manifest";

/**
 * Reusable `AuditPhase` that verifies the built GitHub Pages site output has `dist/index.html`, `dist/.nojekyll`, and a
 * `dist/CNAME` matching `jive.app-github-pages.domain`.
 */
export const siteAuditPhase: AuditPhase<Layer.Success<typeof layerLive>> = {
  id: "github-pages-site",
  timingStep: "audit:site",
  trigger: AuditPhaseTrigger.Always(),
  run: () =>
    Effect.gen(function* () {
      const packageJson = yield* (yield* appGithubPagesModules.Package).load();
      const config = packageJson.jive[ABSTRACT_KEY];
      yield* (yield* appGithubPagesModules.Site).check(config);
      yield* Effect.log(`${SITE_OUTPUT_DIR} is ready to publish`);
    }),
};

export const audit = defineAuditCommand({
  abstraction: ABSTRACT_PACKAGE_NAME,
  description:
    "validate package.json and package.schema.json, type-check, test, lint and format-check the package's own code, then check the build left a site ready to publish: index.html, .nojekyll and the CNAME file the config asks for",
  layer: layerLive,
  maybeManifest: Option.some({
    schema: PackageJsonSchema,
    maybeJsonSchema: Option.none(),
    validate: validateAppGithubPagesManifest,
  }),
  globalInputMatchers: [],
  lintExtensions: [],
  phases: [siteAuditPhase],
  buildTargetMode: AuditBuildTargetMode.LibraryDefault(),
  baseAuditMode: BaseAuditMode.DelegateToLibraryCli(),
});
