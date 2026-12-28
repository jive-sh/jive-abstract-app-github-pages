import { interfaces } from "effective-modules";
import type { IDeployer } from "./deployer/interface";
import type { IHttpsProbe } from "./https-probe/interface";
import type { IJiveCli } from "./jive-cli/interface";
import type { IPackage } from "./package/interface";
import type { IScaffold } from "./scaffold/interface";
import type { ISite } from "./site/interface";
import type { IStaticSiteHost } from "./static-site-host/interface";

export enum AppGithubPagesModules {
  Package = "Package",
  Site = "Site",
  HttpsProbe = "HttpsProbe",
  JiveCli = "JiveCli",
  StaticSiteHost = "StaticSiteHost",
  Deployer = "Deployer",
  Scaffold = "Scaffold",
}

export const appGithubPagesModules = interfaces<
  AppGithubPagesModules,
  {
    Package: IPackage;
    Site: ISite;
    HttpsProbe: IHttpsProbe;
    JiveCli: IJiveCli;
    StaticSiteHost: IStaticSiteHost;
    Deployer: IDeployer;
    Scaffold: IScaffold;
  }
>(AppGithubPagesModules);
