import { interfaces } from "effective-modules";
import type { IConvexFunctions } from "./convex-functions/interface";
import type { IDeployer } from "./deployer/interface";
import type { IGithubActionsIdToken } from "./github-actions-id-token/interface";
import type { IHttpsProbe } from "./https-probe/interface";
import type { IOrganizationDirectory } from "./organization-directory/interface";
import type { IOrganizationSites } from "./organization-sites/interface";
import type { IPackage } from "./package/interface";
import type { IPagesBranchPublisher } from "./pages-branch-publisher/interface";
import type { IScaffold } from "./scaffold/interface";
import type { ISite } from "./site/interface";

export enum AppGithubPagesModules {
  Package = "Package",
  Site = "Site",
  HttpsProbe = "HttpsProbe",
  GithubActionsIdToken = "GithubActionsIdToken",
  ConvexFunctions = "ConvexFunctions",
  OrganizationDirectory = "OrganizationDirectory",
  OrganizationSites = "OrganizationSites",
  PagesBranchPublisher = "PagesBranchPublisher",
  Deployer = "Deployer",
  Scaffold = "Scaffold",
}

export const appGithubPagesModules = interfaces<
  AppGithubPagesModules,
  {
    Package: IPackage;
    Site: ISite;
    HttpsProbe: IHttpsProbe;
    GithubActionsIdToken: IGithubActionsIdToken;
    ConvexFunctions: IConvexFunctions;
    OrganizationDirectory: IOrganizationDirectory;
    OrganizationSites: IOrganizationSites;
    PagesBranchPublisher: IPagesBranchPublisher;
    Deployer: IDeployer;
    Scaffold: IScaffold;
  }
>(AppGithubPagesModules);
