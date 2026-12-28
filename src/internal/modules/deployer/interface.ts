import type { EffectGen } from "effective-modules";
import type { PipelineContext } from "jive-abstract-library";

export interface DeployInput {
  readonly environment: string;
  readonly context: PipelineContext;
}

export interface IDeployer {
  /**
   * Publishes the built site through the repository's Jive organization (`jive org <owner> on static-site-host.site`):
   * reads what the site serves, stages only the files whose blob differs, publishes the whole site in one revision, and
   * waits until GitHub Pages serves it, failing unless it does. Checks first that the site is built and that
   * `environment` is the one the package deploys.
   */
  deploy(input: DeployInput): EffectGen<void, string>;
}
