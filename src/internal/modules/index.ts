import { interfaces } from "effective-modules";
import type { IDeployer } from "./deployer/interface";
import type { IHttpsProbe } from "./https-probe/interface";
import type { IOrganizationSites } from "./organization-sites/interface";
import type { IPackage } from "./package/interface";
import type { IPagesBranchPublisher } from "./pages-branch-publisher/interface";
import type { IScaffold } from "./scaffold/interface";
import type { ISite } from "./site/interface";

export enum AppGithubPagesModules {
  Package = "Package",
  Site = "Site",
  HttpsProbe = "HttpsProbe",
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
    OrganizationSites: IOrganizationSites;
    PagesBranchPublisher: IPagesBranchPublisher;
    Deployer: IDeployer;
    Scaffold: IScaffold;
  }
>(AppGithubPagesModules);
