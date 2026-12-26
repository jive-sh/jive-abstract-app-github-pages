import type { EffectGen } from "effective-modules";
import type { PipelineContext } from "jive-abstract-library";
import type { IdTokenRequest } from "../github-actions-id-token/interface";

export interface DeployInput {
  readonly environment: string;
  readonly context: PipelineContext;
  /** How the deploy job asks GitHub for its ID token, with which the organization's server verifies the job. */
  readonly idTokenRequest: IdTokenRequest;
}

export interface IDeployer {
  /**
   * Requests an ephemeral single-repository SSH deploy key from the repository's Jive organization server, pushes the
   * built site directly to the publishing branch, and waits until GitHub Pages serves the pushed commit, failing
   * unless it does. Checks first that the site is built and that `environment` is the one the package deploys.
   */
  deploy(input: DeployInput): EffectGen<void, string>;
}
