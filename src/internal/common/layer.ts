import { Layer, pipe } from "effect";
import { FetchHttpClient } from "effect/http";
import { BunFileSystem } from "@effect/platform-bun";
import { OSPlatformImpl } from "jive-abstract-library";
import { ConvexFunctionsImpl } from "../modules/convex-functions/impl";
import { DeployerImpl } from "../modules/deployer/impl";
import { GithubActionsIdTokenImpl } from "../modules/github-actions-id-token/impl";
import { HttpsProbeImpl } from "../modules/https-probe/impl";
import { OrganizationDirectoryImpl } from "../modules/organization-directory/impl";
import { OrganizationSitesImpl } from "../modules/organization-sites/impl";
import { PackageImpl } from "../modules/package/impl";
import { PagesBranchPublisherImpl } from "../modules/pages-branch-publisher/impl";
import { ScaffoldImpl } from "../modules/scaffold/impl";
import { SiteImpl } from "../modules/site/impl";

/** Every module this abstract owns, composed most-dependent first. */
export const layerLive = pipe(
  DeployerImpl.Layer,
  Layer.provideMerge(ScaffoldImpl.Layer),
  Layer.provideMerge(PagesBranchPublisherImpl.Layer),
  Layer.provideMerge(OrganizationSitesImpl.Layer),
  Layer.provideMerge(OrganizationDirectoryImpl.Layer),
  Layer.provideMerge(ConvexFunctionsImpl.Layer),
  Layer.provideMerge(GithubActionsIdTokenImpl.Layer),
  Layer.provideMerge(HttpsProbeImpl.Layer),
  Layer.provideMerge(SiteImpl.Layer),
  Layer.provideMerge(PackageImpl.Layer),
  Layer.provideMerge(OSPlatformImpl.Layer),
  Layer.provideMerge(FetchHttpClient.layer),
  Layer.provideMerge(BunFileSystem.layer),
) satisfies Layer.Layer<never, unknown, never>;
