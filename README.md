# jive-abstract-app-github-pages

A [Jive](https://github.com/jive-sh/jive) abstract for static sites served by [GitHub Pages](https://pages.github.com).
A site whose `package.json` extends it gets a full CI/CD pipeline with no pipeline code of its own: every push to
its deploy branch builds the site with whatever generator it uses (Astro, Vite, Bun's HTML bundler, plain files),
publishes it to the repository's `gh-pages` branch through its Jive organization's static site host
(`jive org <owner> on static-site-host.site`), waits until GitHub Pages serves it, and — when a custom `domain` is
configured — reconciles its DNS `CNAME` record (`<domain> -> <owner>.github.io`) for subdomains through `domain-host`
(failing CI hard if reconciliation cannot complete). The repository keeps no secret, and the deploy job holds no GitHub
or DNS credential.

Its CLI is `jive-app-github-pages`, so the target command for a new site is `jive create app github pages`. Today
the same thing is `jive-app-github-pages create <directory>`.

## Vocabulary

- **Site**: the folder `dist/` written by the package's `build` script. Its contents are exactly what GitHub Pages
  serves.
- **Publishing branch**: `gh-pages`. Each deploy adds one commit to it whose tree is the built site, so its history is
  the history of deploys. GitHub Pages serves it when the repository's Pages source is "Deploy from a branch",
  `gh-pages`, `/`
  ([publishing source](https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site)).
- **Custom domain**: the hostname GitHub Pages serves the site at instead of `https://<owner>.github.io/<repository>/`.
  A branch-published site's custom domain is whatever its `CNAME` file names
  ([custom domains](https://docs.github.com/en/pages/configuring-a-custom-domain-for-your-github-pages-site/managing-a-custom-domain-for-your-github-pages-site)),
  so the build writes that file from `domain`, and production deploys reconcile its DNS `CNAME` record
  (`<domain> -> <owner>.github.io`) for subdomains through `domain-host`.

## Extending it

```jsonc
{
  "$schema": "./package.schema.json",
  "name": "@acme/docs",
  "version": "0.1.0",
  "license": "MIT",
  "type": "module",
  "scripts": {
    "jive:cicd:build:plan": "jive-app-github-pages cicd build-plan",
    "jive:cicd:build": "jive-app-github-pages cicd build",
    "jive:cicd:audit": "jive-app-github-pages cicd audit",
    "jive:cicd:deploy:plan": "jive-app-github-pages cicd deploy-plan",
    "jive:cicd:upload-artifacts": "jive-app-github-pages cicd upload-artifacts",
    "jive:cicd:deploy": "jive-app-github-pages cicd deploy",
    "build": "astro build",
    "dev": "jive-app-github-pages dev",
  },
  "devDependencies": {
    "@types/bun": "^1.3.14",
    "jive-abstract-app-github-pages": "^0.12.0",
  },
  "jive": {
    "app-github-pages": {
      "domain": "docs.acme.com",
    },
  },
}
```

The build convention is built in: `package.json` defines a `build` script that writes the built static site into `dist/`
(with `dist/index.html` at the site root).

| Field    | Meaning                                                                                                                                                                          |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `domain` | Bare lowercase hostname (`docs.acme.com`, never `https://…`), or `null` for `https://<owner>.github.io/<repository>/`. Build writes `CNAME`; deploy reconciles DNS via `domain-host`. |

Every field is required and both `package.schema.json` (`propertyNames`) and the manifest validator reject unknown keys.
Both `bun run jive:cicd:build` and `jive-app-github-pages dev` keep `package.schema.json` current, so your editor checks
the block as you type it. The hooks also enforce rules that span fields:

- `package.json` scripts must define `build`.
- Packages still using the transitional legacy `jive.cicd` block (and `jive:cicd:get-config`) must also keep
  `cicd.deploy.previews` false, deploy at most one environment from one branch in `cicd.deploy.branches`, and omit
  `GH_PAGES_DEPLOY_TOKEN` from `cicd.requiredSecrets` (the repository secret versions before 0.3.0 pushed with; see
  [Who publishes the site](#who-publishes-the-site)).

`jive-app-github-pages create <directory> [--name <package>] [--domain <hostname>] [--skip-install]` writes a package
in this shape, with a one-page site in `src/index.html` built by Bun's HTML bundler, a `tsconfig.json`, its
`.gitignore`, a README and its `.github/workflows/pipeline.yml`. The new package passes its own audit.

## What the audit needs

The audit checks the site's own code before it checks the built site. It runs
[jive-abstract-library's audit](https://github.com/jive-sh/jive-abstract-library#the-shared-lint-and-format-settings):
the type check, the tests, the lint that bans `null` and `undefined`, and the format check. A site of only HTML, CSS and
Markdown has nothing for these to check and needs nothing for them. A site with JavaScript or TypeScript needs:

- its code formatted with the library's settings. The audit names each file that isn't, and prints the command that
  formats them.
- a `tsconfig.json`, once it has TypeScript. Plain JavaScript without one is linted by the rules that need no types.
  `create` writes one that adds the browser's types to `jive-abstract-app-github-pages/tsconfig.json`, the strict settings
  of jive-abstract-library, which need `@types/bun`. A site built with a framework keeps the one the framework
  gives it, such as Astro's. TypeScript itself comes with this package; a site that installs its own `typescript` is
  checked with that one.
- in a Bun workspace, `"preserveSymlinks": false` in the `compilerOptions` of a `tsconfig.json` that extends this
  package's. Bun installs a workspace's packages
  [isolated](https://bun.com/docs/pm/isolated-installs), as links that TypeScript must follow to find Bun's types. The
  audit fails without it, saying so. A workspace with `linker = "hoisted"` doesn't need it, and neither does a site
  installed on its own, as its pipeline installs it.

Versions before 0.4.0 checked only the built site.

## What each hook does

| Hook               | Behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `build:plan`       | Validates `package.json` and prints the plan-mode `BuildPlan` JSON (`tasks: [{ id: "base", runsOn: "ubuntu-latest", requiredSecrets: [] }]`, `ordering: "parallel"`). Legacy `get-config` remains available during transition for packages still declaring `jive.cicd`. |
| `build`            | Writes `package.schema.json` (and sets `"$schema": "./package.schema.json"`), validates `package.json` against the abstract's strict schema and cross-field rules, runs `bun run build` and checks it wrote `dist/index.html`, writes `dist/CNAME` naming `domain` or removes one when `domain` is null (with a warning naming what it replaced or removed), and writes an empty `dist/.nojekyll` (which tells GitHub Pages the branch needs no Jekyll build, since Jekyll would otherwise leave out every file and folder starting with `_`, such as Astro's `_astro/`, per [Jekyll](https://docs.github.com/en/pages/setting-up-a-github-pages-site-with-jekyll/about-github-pages-and-jekyll)). |
| `audit`            | Validates `package.json` (strict schema, excess-key check, and cross-field rules), verifies `"$schema": "./package.schema.json"` and that `package.schema.json` exists and matches the current generated schema, runs `jive-abstract-library`'s affected-graph audit (type-check, affected tests, lint, format-check, `renovate.json`; pass `--all` or set `JIVE_AUDIT_FULL=1` for a full run), and runs the `github-pages-site` audit phase checking that `dist/` has `index.html`, `.nojekyll`, and a `CNAME` exactly when `domain` is set, naming it. |
| `deploy:plan`      | In unified plan mode (`JIVE_DEPLOY_ENVIRONMENT` unset), inspects `JIVE_PIPELINE_CONTEXT` and prints a `UnifiedDeployPlan`: on `main` `COMMIT` or `DIRECT_WORKFLOW_RUN` events, plans a `Production` deploy with `requiredSecrets: []` to where the site is served (`https://<domain>/` once the domain answers over https with a valid certificate, `http://<domain>/` before, or `https://<owner>.github.io/<repository>/` without a domain); on pull requests or other branches, prints `{"tasks":[],"ordering":"sequential"}`. When `JIVE_DEPLOY_ENVIRONMENT` is set (legacy fallback), prints `{"deploy":true,"url":…}` for the configured environment. |
| `upload-artifacts` | Nothing; the pipeline's artifact already carries `dist/`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `deploy`           | Checks the site again and verifies `dist/` holds only regular files and folders (no symlinks or `.git` metadata), within the static-site-host provider's limits. Then publishes it through the repository's Jive organization (see [Who publishes the site](#who-publishes-the-site)): reads what the site serves, stages only the files it doesn't, publishes the whole site in one commit on the head it read, asks every 5 seconds whether GitHub Pages serves it (failing when its build fails or after 10 minutes), and — when `domain` is configured — reconciles the custom domain's DNS through `domain-host` (walking suffixes via `domain-host.zone get`, then using hostname+type-scoped `domain-host.record-set` `get`/`create`/`update` on `<zone>/<relativeName>/<type>` to keep a subdomain `CNAME` pointing to `<owner>.github.io`, or validating `<zone>/@/cname`, `<zone>/@/a`, and `<zone>/@/aaaa` for an existing GitHub Pages apex configuration), failing non-zero on conflicts, refusals, or unconfigured apex domains. |

## Who publishes the site

Jive's shared pipeline gives its jobs an ID token and the checkout's read access (`id-token: write`, `contents:
read`), and nothing more, so the job's own `GITHUB_TOKEN` can't push `gh-pages`. A wider grant would apply to every
package's pipeline at once, so it is never widened. The job holds no GitHub credential at all. It asks its Jive
organization, through the organization's
[`static-site-host.site`](https://github.com/jive-sh/jive-resource-provider-static-site-host) resource. The
organization's [GitHub connector](https://github.com/jive-sh/jive-connector-github) keeps the GitHub sign-in sealed and
writes the files to `gh-pages` itself. No Convex storage, archive or deploy key is involved.

The deploy runs Jive's command line, `jive org <owner> on static-site-host.site <action> --input @<file>`, for each
step. It runs the job's own `jive` when one is on `PATH`, and otherwise `bun x @jive-sh/jive`, as the shared
pipeline's telemetry does. The command line signs in as the job with its GitHub Actions ID token, finds the
organization's server and the connection bound to the repository, and prints the connector's answer. `<owner>` is
the repository's GitHub owner in lowercase, `jive-sh` for `jive-sh/docs`, and the site is `<owner>/<repository>`.
The CLI and the organization's connector catalog must support the generated command names. The provider and
wire names stay `publishedFiles`, `stageFiles` and `recordSet`. JSON fields such as `expectedHeadSha` also keep
their original spelling.

The deploy:

1. names each file of `dist/` by its path and its git blob SHA-1 (of `blob <byte length>\0` and its bytes);
2. runs `published-files` to read the current `gh-pages` commit (`null` before the first deploy) and its files;
3. runs `stage-files` for each file whose contents `gh-pages` doesn't hold, the same contents once. Each call carries
   at most 100 files and 2 MiB of contents (`siteFileLimits`), as base64, well under the 5 MiB a Convex function in
   Node.js takes ([Convex's limits](https://docs.convex.dev/production/state/limits)). The deploy checks each file's
   blob the connector answers against the bytes it sent;
4. runs `publish` with every file of the site (`{ files: [{ path, sha }], message, expectedHeadSha }`), where
   `expectedHeadSha` is what `published-files` read. The connector commits exactly those files on that head, so a deploy
   that ran meanwhile is never overwritten, and answers the new commit;
5. runs `publication` with that commit until GitHub Pages serves it or its build fails;
6. when `domain` is set, reconciles DNS through `domain-host` (`domain-host.zone get` suffix-walking to find the owning
   zone under a least-privilege grant, then hostname+type-scoped `domain-host.record-set get`/`create`/`update` on
   `<zone>/<relativeName>/<type>` to keep a subdomain `CNAME` pointing `<domain> -> <owner>.github.io`, or verifying an
   existing GitHub Pages apex configuration via `<zone>/@/cname`, `<zone>/@/a`, and `<zone>/@/aaaa`).

The organization's server decides who is asking from the ID token's claims, never from what the job sends. A deploy
job is the repository (`repository:<id>`), and the organization's grant of `publish` on the repository's own site, pinned
to its GitHub ID, is what lets it publish. A pull request's job, or a build's, is `ci-job:<id>`, which the connector
refuses all three writes whatever it was granted. When a step is refused, `jive` exits non-zero and the deploy fails,
quoting what it printed.

## Preview deployments

A preview deployment for a pull request must uphold four principles:

- **Production isolation.** Never touch production's branch (`gh-pages`), builds or deployment target on a pull
  request. A pull request must not be able to break production, overwrite production files or trigger production
  rebuilds.
- **Origin isolation (Same-Origin Policy).** Never execute untrusted pull-request JavaScript on the production browser
  origin, where the browser's Same-Origin Policy gives it access to production cookies, browser storage, caches and
  Service Worker registrations.
- **Root-relative paths (`/`) without link or `base` hacks.** Serve the preview at the origin's root (`/`) so links
  and asset URLs such as `/docs/intro` or `/assets/app.js` resolve identically to production without rewriting links or
  injecting a per-PR `base` path into the site generator.
- **No per-PR infrastructure churn.** Avoid creating and deleting GitHub repositories, provisioning DNS records and
  waiting on GitHub Pages TLS certificate issuance for every pull request.

GitHub Pages does not support native preview deployments because of two platform constraints:

- **One deployment target per repository.** A repository has one GitHub Pages site fed by one publishing source (one
  `gh-pages` branch or one GitHub Actions artifact source) and bound to at most one custom domain (`CNAME`). Native
  per-PR preview deployments remain an open feature request in GitHub Community Discussions
  ([`[GitHub Pages] Deploy preview option for PRs`](https://github.com/orgs/community/discussions/7730)).
- **No programmable edge or request router.** GitHub Pages serves static files directly from the published tree. It
  has no `_headers` or `_redirects` rules, no edge middleware, and no routing by HTTP header, cookie or query
  parameter. Support for custom HTTP headers
  ([`HTTP Headers (e.g. Content-Security-Policy) on Pages`](https://github.com/orgs/community/discussions/54257)) and
  server-side routing
  ([`GitHub Pages does not support routing for single page apps`](https://github.com/orgs/community/discussions/64096))
  likewise remain open requests in GitHub Community Discussions.

### Why common workarounds fall short

| Approach                                       | Production isolation | Origin isolation           | Root (`/`) paths       | No repo/DNS/TLS churn | Trade-off                                                                                                       |
| ---------------------------------------------- | -------------------- | -------------------------- | ---------------------- | --------------------- | --------------------------------------------------------------------------------------------------------------- |
| Subfolder on production `gh-pages` branch      | No                   | No                         | No                     | Yes                   | Mutates `gh-pages`, rebuilds production on every PR push, runs PR JS on production origin, breaks `/` paths     |
| Client-side or Service Worker routing on Pages | No                   | No                         | No (misses first load) | Yes                   | Pages ignores headers and cookies; worker runs on production origin, misses first load, can wedge browsers      |
| One shared separate preview repository         | Yes                  | Yes (from prod; PRs share) | No                     | Yes                   | Isolates production, but concurrent PRs share `/pr-<N>/` subpaths and break `/` paths without dynamic `base`    |
| Ephemeral repo and custom subdomain per PR     | Yes                  | Yes                        | Yes                    | No                    | Creates and deletes a GitHub repo, manages DNS records and waits on GitHub Pages TLS issuance for every PR      |
| Programmable edge proxy in front of Pages      | Depends on storage   | Only on per-PR subdomains  | Yes                    | Depends on routing    | Routing runs in the proxy rather than GitHub Pages; same-origin session routing keeps Same-Origin Policy risks  |
| Static-site host with native previews          | Yes                  | Yes                        | Yes                    | Yes                   | Meets all four principles natively; hosts the site outside GitHub Pages                                         |

- **Subfolder on the repository's `gh-pages` branch** (for example, `rossjrw/pr-preview-action` publishing each PR to
  `/pr-preview/pr-<N>/`): violates production isolation, origin isolation and root-relative paths. Every pull-request
  push commits to the production `gh-pages` branch and triggers a production GitHub Pages rebuild. Because the preview
  loads from the production origin, untrusted pull-request JavaScript executes under production's Same-Origin Policy
  with access to production storage, cookies and Service Worker scope. Serving under `/pr-preview/pr-<N>/` also breaks
  root-relative links unless every link and asset respects a dynamic `base` path. (In this abstract, pull-request jobs
  authenticate as `ci-job:<id>` and are denied writes to `gh-pages`.)
- **Client-side or Service Worker header/cookie routing on GitHub Pages alone**: violates production isolation, origin
  isolation and root-relative first loads. GitHub Pages ignores request headers and cookies when serving files, so
  routing cannot happen on the host. Emulating header or cookie routing in a Service Worker still runs on the
  production origin, misses first-load navigation until the worker installs and activates, and can wedge production for
  that browser if a broken pull-request worker caches bad responses or fails to unregister.
- **One shared separate preview repository** (for example, `<repo>-previews/pr-<N>/`): satisfies production isolation
  (separate repository, branch, origin and Pages builds), but still violates root-relative paths. Because the preview
  repository still has one GitHub Pages site, concurrent pull requests must share subpaths under `/pr-<N>/`, breaking
  root-relative links unless the build rewrites paths around a dynamic `base` (and concurrent pull requests still share
  one preview origin with each other).
- **Ephemeral repository and custom subdomain per PR**: satisfies production isolation, origin isolation and
  root-relative `/` paths, but fails on per-PR infrastructure churn. Every pull request requires creating and deleting
  a GitHub repository, creating and cleaning up DNS records, and waiting on GitHub Pages TLS certificate issuance for
  each new hostname.
- **Programmable edge proxy in front of GitHub Pages** (for example, a Cloudflare Worker doing Telepresence-style
  session/header routing or per-PR subdomain routing): moves request routing into the proxy rather than GitHub Pages.
  Per-PR subdomain routing preserves origin isolation and `/` paths while requiring separate preview storage and
  wildcard DNS/TLS; same-origin session or header routing avoids per-PR hostnames and infrastructure churn, but keeps
  pull-request code on the production origin and requires careful Same-Origin Policy scoping.
- **Static-site hosts with native previews** (for example, Cloudflare Pages, Cloudflare Workers Static Assets, Vercel
  and Netlify): satisfy all four principles natively with isolated per-PR deployments on dedicated per-PR origins
  served at `/`.

### Direction and current status

Header/session-based routing (Telepresence-style) — routing a reviewer's session via a request header or cookie to an
isolated preview build without touching production's branch or builds — is likely the right direction for preview
deployments on GitHub Pages, either if GitHub Pages adds request/header routing or through a programmable edge router
paired with isolated preview storage.

Teams that need native preview deployments today should use a Cloudflare Pages abstract
(`jive-abstract-app-cloudflare-pages`) rather than working around GitHub Pages' single-target model.

`jive-abstract-app-github-pages` does not enable preview deployments today while a production-isolated mechanism is
decided (tracked in
[jive-sh/jive-abstract-app-github-pages#4](https://github.com/jive-sh/jive-abstract-app-github-pages/issues/4)). On
pull requests and non-deploy branches, `deploy:plan` emits an empty plan (`{"tasks":[],"ordering":"sequential"}`), and
packages still using the legacy `jive.cicd` block must keep `cicd.deploy.previews` false.

## Limitations and open questions

- **Pages must already be set up on the repository and granted for `publish`.** A deploy job's grant is `publish` on
  its own `site` resource (`static-site-host.site`), the narrowest permission the static-site-host provider declares.
  Creating a Pages site or changing its source takes `administer`, which `sites.setup` uses during the organization's
  deploy. So does changing the domain: a `CNAME` naming another domain than the site's, or a site served at a domain
  dropping its `CNAME`, is refused.
- **The organization must have a connected `jive-connector-github` 0.11.0 or later**, implementing
  `jive-resource-provider-static-site-host` 0.3.0. An older connector answers that `static-site-host.site` has no
  action `publishedFiles`.
- **A file may be at most 2 MiB and a site at most 5,000 files**, what one `stageFiles` call and one `publish` manifest
  carry. The deploy refuses a larger site before it asks anything.
- **GitHub limits how many objects an account creates.** Text files go to GitHub in one request per staging call, and
  any other file is one request of its own, counted against GitHub's
  [secondary rate limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api) (80
  content-creating requests a minute). The connector waits out a short limit, so a first deploy of a site with
  hundreds of images can be slow or fail; a later deploy stages only what changed.
- **https is not enforced.** "Enforce HTTPS" is a Pages setting that needs `administer` as well.
- **Custom-domain DNS reconciliation uses least-privilege `domain-host.recordSet` grants.** Reconciling a custom
  domain requires a `domain-host` connector implementing `jive-resource-provider-domain-host` 0.4.0 or later (such as
  `jive-connector-cloudflare` 0.10.0+). Subdomain deploys need only `read` on `domain-host.zone` `<zone>` and
  `read`/`write` on `domain-host.recordSet` `<zone>/<relativeName>/cname` (no wildcard `*` record grants); the connector
  enforces CNAME conflict safety server-side.
- **Apex custom domains require pre-configured DNS records.** For subdomains (`relativeName !== "@"`, e.g.
  `docs.example.com`), deploy automatically creates or updates the `CNAME` record set pointing to `<owner>.github.io`
  via `domain-host.record-set`, failing hard on conflicts or refusals. For apex domains (`relativeName === "@"`), GitHub
  Pages requires the 4 GitHub Pages `A` records (`185.199.108.153`, `185.199.109.153`, `185.199.110.153`,
  `185.199.111.153`, optionally paired with GitHub Pages' 4 `AAAA` records) or provider CNAME flattening to
  `<owner>.github.io`; deploy checks `<zone>/@/cname`, `<zone>/@/a`, and `<zone>/@/aaaa` via `domain-host.record-set get`,
  accepts an existing valid apex configuration without mutating DNS, and fails hard with an actionable message otherwise
  rather than writing an RFC-invalid apex `CNAME`.
- **No previews.** A repository has one Pages site and no request router, so pull requests do not deploy previews
  today; see [Preview deployments](#preview-deployments) and
  [jive-sh/jive-abstract-app-github-pages#4](https://github.com/jive-sh/jive-abstract-app-github-pages/issues/4) for
  the isolation requirements, why common GitHub Pages workarounds fall short, and the open tracking issue.
- **One owner's site.** A repository named `<owner>.github.io` is the owner's own site and is served at its root;
  every other repository is served under `/<repository>/`, so a site without a domain must be built for that base
  path (Astro's `base`, Vite's `base`).

Versions 0.5.0 to 0.7.0 asked the organization for an SSH deploy key and pushed `gh-pages` themselves. GitHub refuses
deploy keys in an organization that disables them (`deploy_keys_enabled_for_repositories: false`, as jive-sh does), and
a key put a credential that writes to GitHub in the job.

## How it is tested

This repository is a library: its own pipeline publishes it to npm and never deploys a site. `bun run
jive:cicd:audit` type-checks it, runs the tests a change can affect, then lints it and checks its formatting, as
[jive-abstract-library](https://github.com/jive-sh/jive-abstract-library) does for every package. No test reaches GitHub
or any Jive server:

- Unit and integration tests (`src/**/*.test.ts`) cover:
  - the manifest's rules, the site URLs, and the scaffold, whose `package.json` passes every rule and needs no secret;
  - the site's build of a real folder, with a fake build script: the `CNAME` it writes, replaces or removes, `files`
    rejecting symbolic links and `.git` metadata, and each file's blob SHA-1 checked against `git hash-object`;
  - the full argument list and JSON input for all four site operations and all four DNS operations, with a mock
    process for both `jive` on `PATH` and `bun x @jive-sh/jive`, including the one-time Bun version check;
  - `StaticSiteHostImpl` against a recording of the command line: each action's input, a `null` head, each answer's
    shape, a site the host has no record of, and staged blobs that don't match their bytes;
  - `DomainHostImpl` against a recording of the command line: `recordSetId` formatting, `domain-host.zone get`, and
    `domain-host.record-set` `get`/`create`/`update`, TTL decoding, missing record sets, permission refusals naming the
    exact `<zone>/<relativeName>/<type>` scope, and unexpected shapes;
  - `DeployerImpl` against fake modules and a test clock: deploys without custom domains (making zero `domain-host`
    calls), staging only changed contents once each, batching by count and by bytes, limits, failed builds and timeouts,
    and custom-domain DNS reconciliation (least-privilege suffix-walking, subdomain `CNAME` recordSet
    create/update/idempotency to `<owner>.github.io`, delegated sub-zones and multi-label relative names, existing valid
    apex `A`/`AAAA`/flattened `CNAME` acceptance via `<zone>/@/{cname,a,aaaa}`, fail-hard on unconfigured/misconfigured
    apex, server-side CNAME conflicts, missing zones, and refusals).
- `test/hooks.test.ts` runs `build:plan`, `build`, unified and legacy `deploy:plan`, legacy `get-config`, `upload-artifacts` and `deploy` through the CLI from
  source against the fixture site in `test/fixture`. `deploy` runs against a `jive` on `PATH` that stands in for the
  organization (`test/fake-jive.ts`), keeping the site's files and DNS zones/record sets between deploys: a first
  deploy, a second that stages nothing, a refusal, a failed build, and custom-domain DNS reconciliation (create/update,
  idempotency, and DNS refusal failing non-zero). It also runs `create`, then the new package's own build, audit and
  `dev`.

What only a consumer's pipeline can test: that the organization's server and its GitHub connector accept the deploy
job and refuse the rest, that `bun x @jive-sh/jive` signs in as the job, that the connector writes the files to
`gh-pages` on live GitHub, that GitHub Pages builds the commit, and how long a real build takes.
