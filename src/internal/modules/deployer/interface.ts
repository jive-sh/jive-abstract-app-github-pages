import type { EffectGen } from "effective-modules";
import type { PipelineContext } from "jive-abstract-library";

export interface DeployInput {
  readonly environment: string;
  readonly context: PipelineContext;
}

export interface IDeployer {
  /**
   * Hands the built site to Jive, which publishes it, and waits until GitHub Pages serves it. Checks first that the
   * site is built and that `environment` is the one the package deploys. Jive refuses a repository whose GitHub Pages
   * would not serve what it publishes before publishing anything, and its reason fails the deploy.
   */
  deploy(input: DeployInput): EffectGen<void, string>;
}
