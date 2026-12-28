import type { EffectGen } from "effective-modules";
import type { PipelineContext } from "jive-abstract-library";

export interface DeployInput {
  readonly environment: string;
  readonly context: PipelineContext;
}

export interface IDeployer {
  /**
   * Requests an ephemeral single-repository SSH deploy key directly from the repository's Jive organization server via
   * `jive org`, pushes the built site directly to the publishing branch, and waits until GitHub Pages serves the pushed
   * commit, failing unless it does. Checks first that the site is built and that `environment` is the one the package
   * deploys.
   */
  deploy(input: DeployInput): EffectGen<void, string>;
}
