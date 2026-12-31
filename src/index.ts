/**
 * The public surface of this abstract: the package.json shape a site extending it must have, and its scaffold. The
 * hooks themselves ship as the `jive-app-github-pages` command.
 */
export {
  ABSTRACT_KEY,
  AppGithubPagesSchema,
  JiveBlockSchema,
  JivePackageConfig,
  PackageJsonSchema,
  RETIRED_DEPLOY_TOKEN_SECRET,
  SITE_BUILD_SCRIPT,
  SITE_OUTPUT_DIR,
  crossFieldErrors,
  siteDeployTarget,
  type AppGithubPagesConfig,
  type DeployTarget,
  type PackageJson,
} from "./internal/public/manifest";
export { scaffoldFiles, type ScaffoldFiles, type ScaffoldInput } from "./internal/public/scaffold";
export { customDomainUrl, githubIoUrl, githubPagesCnameTarget } from "./internal/public/site-url";
