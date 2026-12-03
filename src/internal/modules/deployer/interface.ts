import type { EffectGen } from "effective-modules";
import type { PipelineContext } from "jive-abstract-library";
import type { IdTokenRequest } from "../github-actions-id-token/interface";

export interface DeployInput {
  readonly environment: string;
  readonly context: PipelineContext;
  /** How the deploy job asks GitHub for its ID token, with which the organization's server knows which site is its own. */
  readonly idTokenRequest: IdTokenRequest;
}

export interface IDeployer {
  /**
   * Has the repository's organization publish the built site to the repository's publishing branch, through the
   * organization's own server and its GitHub Pages connector, then waits until GitHub Pages serves the commit,
   * failing unless it does. Checks first that the site is built and that `environment` is the one the package
   * deploys.
   */
  deploy(input: DeployInput): EffectGen<void, string>;
}
