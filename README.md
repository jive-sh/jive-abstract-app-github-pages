# jive-abstract-app-github-pages

A [Jive](https://github.com/jive-sh/jive) abstract for static sites served by [GitHub Pages](https://pages.github.com).
A site whose `package.json` extends it gets a full CI/CD pipeline with no pipeline code of its own: every push to
its deploy branch builds the site with whatever generator it uses (Astro, Vite, Bun's HTML bundler, plain files),
has its Jive organization's server publish the result to the repository's `gh-pages` branch, and waits until GitHub
Pages serves it. The repository keeps no secret: the pipeline holds no credential that can push.

Its CLI is `jive-app-github-pages`, so the target command for a new site is `jive create app github pages`. Today
the same thing is `jive-app-github-pages create <directory>`.

## Vocabulary

- **Site**: the folder the package's own build script writes, `outputDir`. Its contents are exactly what GitHub
  Pages serves.
- **Publishing branch**: `gh-pages`. Each deploy adds one commit to it whose tree is the site, so its history is
  the history of deploys. GitHub Pages serves it when the repository's Pages source is "Deploy from a branch",
  `gh-pages`, `/`
  ([publishing source](https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site)).
- **Custom domain**: the hostname GitHub Pages serves the site at instead of `https://<owner>.github.io/<repository>/`.
  A branch-published site's custom domain is whatever its `CNAME` file names
  ([custom domains](https://docs.github.com/en/pages/configuring-a-custom-domain-for-your-github-pages-site/managing-a-custom-domain-for-your-github-pages-site)),
  so the build writes that file from `domain`.

## Extending it

```jsonc
{
  "$schema": "./package.schema.json",
  "name": "@acme/docs",
  "version": "0.1.0",
  "license": "MIT",
  "type": "module",
  "scripts": {
    "jive:cicd:get-config": "jive-app-github-pages cicd get-config",
    "jive:cicd:build": "jive-app-github-pages cicd build",
    "jive:cicd:audit": "jive-app-github-pages cicd audit",
    "jive:cicd:deploy:plan": "jive-app-github-pages cicd deploy-plan",
    "jive:cicd:upload-artifacts": "jive-app-github-pages cicd upload-artifacts",
    "jive:cicd:deploy": "jive-app-github-pages cicd deploy",
    "build": "astro build",
    "dev": "jive-app-github-pages dev"
  },
  "devDependencies": { "@types/bun": "^1.3.14", "jive-abstract-app-github-pages": "^0.4.0" },
  "jive": {
    "cicd": {
      "deploy": { "verb": "Deploy to", "branches": { "main": ["Production"] }, "previews": false, "sequentially": true },
      "runsOnPullRequests": true,
      "runsOn": "ubuntu-latest",
      "requiredSecrets": []
    },
    "app-github-pages": {
      "buildScript": "build",
      "outputDir": "dist",
      "domain": "docs.acme.com"
    }
  }
}
```

| Field | Meaning |
| --- | --- |
| `buildScript` | The `package.json` script that writes the site into `outputDir`; the build hook runs `bun run <buildScript>`. |
| `outputDir` | The folder, relative to the package, holding the built site. Never the package itself, never outside it. |
| `domain` | A bare lowercase hostname (`docs.acme.com`, never `https://…`), or `null` for `https://<owner>.github.io/<repository>/`. |

Every field is required, so the schema shows everything you can configure. `jive-app-github-pages dev` keeps
`package.schema.json` current, so your editor checks the block as you type it. The hooks also enforce rules that
span fields:

- `cicd.deploy.previews` is false, and `cicd.deploy.branches` deploys at most one environment from one branch: a
  repository has one GitHub Pages site, so there is nowhere else to deploy to.
- `cicd.requiredSecrets` doesn't list `GH_PAGES_DEPLOY_TOKEN`, the repository secret versions before 0.3.0 pushed
  with: the deploy job would ask Jive for it and fail, since nothing issues it (see
  [Who publishes the site](#who-publishes-the-site)).
- `buildScript` names a script in `package.json`, and not a `jive:cicd:*` hook, which would loop.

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

| Hook | Behavior |
| --- | --- |
| `get-config` | Prints the validated `jive` block as JSON. |
| `build` | Runs `bun run <buildScript>` and checks it wrote `<outputDir>/index.html`. Then writes `CNAME` naming `domain`, or removes one when `domain` is null (with a warning naming what it replaced or removed), and writes an empty `.nojekyll`, which tells GitHub Pages the branch needs no Jekyll build. Jekyll would otherwise leave out every file and folder starting with `_`, such as Astro's `_astro/` ([Jekyll](https://docs.github.com/en/pages/setting-up-a-github-pages-site-with-jekyll/about-github-pages-and-jekyll)). |
| `audit` | Type-checks, tests, lints and format-checks the package's own code (see [What the audit needs](#what-the-audit-needs)). Then checks the site has `index.html`, `.nojekyll`, and a `CNAME` exactly when `domain` is set, naming it. |
| `deploy:plan` | Plans a deploy (`{"deploy":true,"url":…}`) to where the site is served: `https://<domain>/` once the domain answers over https with a valid certificate, `http://<domain>/` before (GitHub Pages issues the certificate only after the domain's DNS points at it), or `https://<owner>.github.io/<repository>/` without a domain. |
| `upload-artifacts` | Nothing; the pipeline's artifact already carries `outputDir`. |
| `deploy` | Checks the site again and packs `outputDir` into one gzipped tar of its files. Then it asks Jive's server where the repository's organization's server is, hands that server the archive, and has it publish the site (see [Who publishes the site](#who-publishes-the-site)). It then asks every 5 seconds whether GitHub Pages serves the published commit, until it does (success) or its build failed (failure, with GitHub's reason), for at most 10 minutes. |

## Who publishes the site

Jive's shared pipeline gives its jobs an ID token and the checkout's read access (`id-token: write`, `contents:
read`), and nothing more, so the job's own `GITHUB_TOKEN` can't push `gh-pages`. A wider grant would apply to every
package's pipeline at once, so it is never widened. Instead the site is written by the
[GitHub Pages connector](https://github.com/jive-sh/jive-connector-static-site-host-github-pages) installed in the
server of the repository's Jive organization. That connector holds the organization's GitHub sign-in sealed and
gives it to no one, so the deploy job never holds a credential that can push.

The deploy job:

1. asks GitHub for its ID token for Jive's main server, and reads the organization's server from
   `organizationBuildPlan:authenticatedUrl`, the same read
   [jive-abstract-organization](https://github.com/jive-sh/jive-abstract-organization)'s deploy plan makes. The
   organization is the one named after the repository's GitHub owner, `jive-sh` for `jive-sh/docs`;
2. asks GitHub for a fresh ID token for the organization's server (audience `jive-organization:<organization>`) and
   sends it as a bearer to `POST /ci/pages/archive-upload-url` on the organization's Convex HTTP Actions host;
3. POSTs the gzip archive to the one-time URL without a bearer. The server binds the returned storage ID to the
   repository that requested the URL;
4. has the server publish it (`POST /ci/pages/publish`). The connector makes `gh-pages` hold exactly the archive's
   files in one commit on the head it read, and answers that commit. A site the branch already holds and GitHub has
   built is answered with its commit; one whose build failed or never ran is committed again, which starts a build;
5. asks the server whether GitHub Pages serves that commit (`POST /ci/pages/publication`) until it does or fails.

The organization's server decides everything from the ID token's claims, never from what the job sends. It answers
only a deploy job of Jive's shared pipeline (`jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/main`),
on `main`, after a push or a manual run, in one of the organization's repositories. The site it publishes is always
that repository's own. A pull request's build gets nothing, and so does a job of any other workflow, branch or
organization. Each answer is either what was asked for or `{"status":"refused","reason":…}`, and the deploy fails
with that reason. When an HTTP 400, 401 or 403 comes without a reason the abstract can read, the deploy's error says
so: the body is not JSON, or it is JSON in another shape.

## Limitations and open questions

- **Pages must already be set up on the repository.** A deploy job's grant is `publish` on its own site, the
  narrowest the static-site-host provider declares; creating a Pages site or changing its source takes
  `administer`. So a repository without Pages, or whose source isn't `gh-pages` at `/`, fails its deploy with the
  connector's reason and the settings page to change. Whether a deploy job should also get `administer` on its own
  site, so its deploy provisions Pages, is open.
- **The organization's server must offer the Pages CI HTTP routes** above and have a GitHub Pages connection.
  The abstract uses the recorded hosted Convex URL to find these routes, mapping `.convex.cloud` to `.convex.site`.
  Until it does, the deploy fails at step 2 or 4 with the server's own error.
- **The abstract looks up the organization named after the repository's GitHub owner.** Jive's main server uses the
  repository's registration when it exists. For an unregistered repository, it uses the organization bound to the
  repository's GitHub owner ID. The resolved organization must match the requested name.
- **https is not enforced.** "Enforce HTTPS" is a Pages setting that needs `administer` as well.
- **The DNS record is not created.** `domain` makes GitHub Pages serve the site there; the record pointing the
  domain at GitHub Pages is yours to create at your DNS provider.
- **No previews.** A repository has one Pages site, so a pull request has nowhere of its own to deploy to.
- **One owner's site.** A repository named `<owner>.github.io` is the owner's own site and is served at its root;
  every other repository is served under `/<repository>/`, so a site without a domain must be built for that base
  path (Astro's `base`, Vite's `base`).
- **Size.** The connector publishes an archive of at most 20 MiB holding at most 5000 files, none over 8 MiB.

## How it is tested

This repository is a library: its own pipeline publishes it to npm and never deploys a site. `bun run
jive:cicd:audit` type-checks it, runs the tests a change can affect, then lints it and checks its formatting, as
[jive-abstract-library](https://github.com/jive-sh/jive-abstract-library) does for every package. No test reaches GitHub
or any Jive server:

- Unit tests (`src/**/*.test.ts`) cover:
  - the manifest's rules, the site URLs, and the scaffold, whose `package.json` passes every rule and needs no secret;
  - the site's build of a real folder, with a fake build script: the `CNAME` it writes, replaces or removes;
  - the site's archive of a real folder, unpacked again with the strict tar decoder the connector uses;
  - the deploy's sequence against fake modules and a test clock: served at once, served after building, a failed
    build, a timeout, no server for the organization, and a refused publish;
  - the organization directory against fake modules: which of Jive's functions it reads, with which audience;
  - calls of a Convex deployment over real HTTP against a local stand-in, and that an answer in the wrong shape is
    described without being quoted;
  - publishing over real HTTP against a local stand-in for GitHub's ID token endpoint
    and an organization's server. These tests check which token goes to which address, that the upload carries
    none, and that the job's request token reaches only GitHub. They also check each refusal, a refusal whose reason
    can't be read, and answers outside the contract;
  - the audit's check of the `CNAME` file against `domain`.
- `test/hooks.test.ts` runs `get-config`, `build`, `deploy:plan`, `upload-artifacts` and `deploy`'s ID token check
  through the CLI from source against the fixture site in `test/fixture`. It also runs `create`, then the new package's
  own build, audit and `dev`. The audit passes that package as created and with a script and a test of its own, and fails
  it on a `null` in its code or a built site that isn't ready.

What only a consumer's pipeline can test: that the organization's server accepts its deploy job and refuses the rest,
that its connector publishes and GitHub Pages builds the commit, and how long a real build takes.
