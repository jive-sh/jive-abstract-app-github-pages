import { interfaces } from "effective-modules";
import type { IDeployer } from "./deployer/interface";
import type { IHttpsProbe } from "./https-probe/interface";
import type { IPackage } from "./package/interface";
import type { IJiveSites } from "./jive-sites/interface";
import type { IScaffold } from "./scaffold/interface";
import type { ISite } from "./site/interface";
import type { ISiteArchive } from "./site-archive/interface";

export enum AppGithubPagesModules {
  Package = "Package",
  Site = "Site",
  HttpsProbe = "HttpsProbe",
  SiteArchive = "SiteArchive",
  JiveSites = "JiveSites",
  Deployer = "Deployer",
  Scaffold = "Scaffold",
}

export const appGithubPagesModules = interfaces<AppGithubPagesModules, {
  Package: IPackage;
  Site: ISite;
  HttpsProbe: IHttpsProbe;
  SiteArchive: ISiteArchive;
  JiveSites: IJiveSites;
  Deployer: IDeployer;
  Scaffold: IScaffold;
}>(AppGithubPagesModules);
