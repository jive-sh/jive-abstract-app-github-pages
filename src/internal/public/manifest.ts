import { Array as Arr, Option, Schema, SchemaTransformation } from "effect";
import { CicdSchema, makeJivePackageJsonSchema, type CicdConfig } from "jive-abstract-library";

/**
 * The shape a package.json must have to be built and deployed by this abstract. The dev server and build hook turn
 * `PackageJsonSchema` into the JSON Schema written beside the package's own package.json, and every hook decodes
 * against it, then checks strict `jive` keys and `crossFieldErrors`.
 */

/** The abstract's own block under `jive`, named after its kind as every abstract's block is. */
export const ABSTRACT_KEY = "app-github-pages";

/** Standard package.json script that builds the site into `SITE_OUTPUT_DIR`. */
export const SITE_BUILD_SCRIPT = "build";

/** Standard folder, relative to the package root, holding the built site GitHub Pages serves. */
export const SITE_OUTPUT_DIR = "dist";

/**
 * The repository secret versions before 0.3.0 pushed the publishing branch with. The organization's static-site-host
 * connector publishes the site now, so the deploy holds no GitHub credential, and a package still listing it would have
 * the deploy job ask Jive for a token no connector issues.
 */
export const RETIRED_DEPLOY_TOKEN_SECRET = "GH_PAGES_DEPLOY_TOKEN";

/**
 * A bare lowercase hostname of two or more DNS labels, such as "docs.example.com": no scheme, port or path. It is
 * written as the site's CNAME file, which holds the hostname alone
 * (https://docs.github.com/en/pages/configuring-a-custom-domain-for-your-github-pages-site/managing-a-custom-domain-for-your-github-pages-site).
 */
const Hostname = Schema.NonEmptyString.check(
  Schema.isMaxLength(253),
  Schema.isPattern(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/),
);

/**
 * `Schema.OptionFromNullOr`, spelled out so the description sits on the nullable shape the JSON Schema is generated
 * from; one on the Option it decodes to never reaches the editor.
 */
const Domain = Schema.NullOr(Hostname)
  .annotate({
    description:
      'The site\'s custom domain, e.g. "docs.example.com", or null to serve it at https://<owner>.github.io/<repository>/. The build writes the CNAME file and production deploys reconcile its DNS CNAME record (<domain> -> <owner>.github.io) for subdomains through domain-host.',
  })
  .pipe(Schema.decodeTo(Schema.Option(Schema.toType(Hostname)), SchemaTransformation.optionFromNullOr()));

/** Constrains generated Draft-07 JSON Schema property names to `keys` so editors reject unknown keys immediately. */
const allowOnlyKeys = (keys: ReadonlyArray<string>) =>
  Schema.makeFilter(() => true, {
    toJsonSchema: () => ({ propertyNames: { enum: [...keys] } }),
  });

/** The `app-github-pages` block. Every field is required and no additional properties are allowed. */
export const AppGithubPagesSchema = Schema.Struct({
  domain: Domain,
}).check(allowOnlyKeys(["domain"]));
export type AppGithubPagesConfig = Schema.Schema.Type<typeof AppGithubPagesSchema>;

/**
 * Transitional `jive.cicd` schema for GitHub Pages packages: identical to `CicdSchema` except `deploy.previews` is
 * constrained to `false` directly in the schema so `package.schema.json` rejects `"previews": true` in editors and
 * every hook rejects it at decode time.
 */
export const GithubPagesCicdSchema = Schema.Struct({
  ...CicdSchema.fields,
  deploy: Schema.Struct({
    ...CicdSchema.fields.deploy.fields,
    previews: Schema.Literal(false).annotate({
      description: "Must be false: a repository has one GitHub Pages site and no request router, so pull-request preview deployments are not supported.",
    }),
  }),
});

/** The `jive` block, validated strictly (`onExcessProperty: "error"`) so unknown keys under `jive` or `app-github-pages` fail. */
export const JiveBlockSchema = Schema.Struct({
  cicd: Schema.OptionFromOptionalKey(GithubPagesCicdSchema),
  "app-github-pages": AppGithubPagesSchema,
}).check(allowOnlyKeys(["cicd", ABSTRACT_KEY]));

/** The `jive` block, as `jive:cicd:get-config` prints it. */
export const JivePackageConfig = Schema.Struct({
  cicd: GithubPagesCicdSchema,
  "app-github-pages": AppGithubPagesSchema,
});
export type JivePackageConfig = Schema.Schema.Type<typeof JivePackageConfig>;

const BasePackageJsonSchema = makeJivePackageJsonSchema({
  "app-github-pages": AppGithubPagesSchema,
});

export const PackageJsonSchema = Schema.Struct({
  ...BasePackageJsonSchema.fields,
  jive: JiveBlockSchema,
}).check(
  Schema.makeFilter((manifest) =>
    Option.isSome(Option.fromUndefinedOr(manifest.scripts["jive:cicd:build:plan"])) || Option.isSome(manifest.jive.cicd)
      ? true
      : 'jive.cicd is required when scripts does not define "jive:cicd:build:plan"',
  ),
);
export type PackageJson = Schema.Schema.Type<typeof PackageJsonSchema>;

/** The environment a package deploys its site to, and the branch that deploys it. */
export interface DeployTarget {
  readonly branch: string;
  readonly environment: string;
}

function deployTargets(cicd: CicdConfig): ReadonlyArray<DeployTarget> {
  return Object.entries(cicd.deploy.branches).flatMap(([branch, environments]) => environments.map((environment) => ({ branch, environment })));
}

/** Default plan-mode GitHub Pages deployment settings when a migrated package omits the legacy `jive.cicd` block. */
export const DEFAULT_DEPLOY_BRANCH = "main";
export const DEFAULT_DEPLOY_ENVIRONMENT = "Production";
export const DEFAULT_DEPLOY_VERB = "Deploy to";
export const DEFAULT_RUNNER = "ubuntu-latest";

/**
 * Where the site deploys, once `crossFieldErrors` has passed, which leaves at most one: a repository has one GitHub
 * Pages site. None when `cicd.deploy.branches` is `{}`.
 */
export function siteDeployTarget(cicd: CicdConfig): Option.Option<DeployTarget> {
  return Arr.head(deployTargets(cicd));
}

/**
 * Resolves the site's deploy target: honors legacy `jive.cicd.deploy.branches` when present (including `{}` for no
 * deploy), and defaults to `Production` on `main` for migrated plan-mode packages without `jive.cicd`.
 */
export function resolvedSiteDeployTarget(maybeCicd: Option.Option<CicdConfig>): Option.Option<DeployTarget> {
  return Option.match(maybeCicd, {
    onNone: () => Option.some({ branch: DEFAULT_DEPLOY_BRANCH, environment: DEFAULT_DEPLOY_ENVIRONMENT }),
    onSome: (cicd) => siteDeployTarget(cicd),
  });
}

/**
 * Rules that span `cicd`, `scripts` and `app-github-pages`, which no field-level check can see. Returned as one
 * message per broken rule, so a manifest that breaks several is fixed in one pass.
 */
export function crossFieldErrors(
  packageJson: Pick<PackageJson, "scripts"> & { readonly jive: { readonly cicd: Option.Option<CicdConfig>; readonly [ABSTRACT_KEY]: AppGithubPagesConfig } },
): ReadonlyArray<string> {
  const { cicd: maybeCicd } = packageJson.jive;
  const errors: Array<string> = [];

  if (Option.isSome(maybeCicd)) {
    const cicd = maybeCicd.value;
    if (cicd.deploy.previews) {
      errors.push("cicd.deploy.previews must be false: a repository has one GitHub Pages site, so a pull request has no site of its own to deploy to");
    }
    const targets = deployTargets(cicd);
    if (targets.length > 1) {
      errors.push(
        `cicd.deploy.branches must deploy at most one environment from one branch, since a repository has one GitHub Pages site; it deploys ${targets.map(({ branch, environment }) => `"${environment}" from "${branch}"`).join(", ")}`,
      );
    }
    if (Option.exists(Option.fromUndefinedOr(cicd.requiredSecrets), (secrets) => secrets.includes(RETIRED_DEPLOY_TOKEN_SECRET))) {
      errors.push(
        `cicd.requiredSecrets must not list "${RETIRED_DEPLOY_TOKEN_SECRET}": the organization's static-site-host connector publishes the site, so the deploy needs no repository secret, and the deploy job would fail asking Jive for one; remove it, and the repository's secret of that name`,
      );
    }
  }
  if (!Object.hasOwn(packageJson.scripts, SITE_BUILD_SCRIPT)) {
    errors.push(`package.json scripts must define "${SITE_BUILD_SCRIPT}", which writes the built site into "${SITE_OUTPUT_DIR}/"`);
  }
  return errors;
}
