# jive-abstract-app-github-pages

A [Jive](https://github.com/jive-sh/jive) abstract for static sites served by [GitHub Pages](https://pages.github.com).
A site whose `package.json` extends it gets a full CI/CD pipeline with no pipeline code of its own: every push to
its deploy branch builds the site with whatever generator it uses (Astro, Vite, Bun's HTML bundler, plain files),
hands the result to Jive, which publishes it to the repository's `gh-pages` branch, and waits until GitHub Pages serves it.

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
  "devDependencies": { "jive-abstract-app-github-pages": "^0.3.0" },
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
- `cicd.requiredSecrets` is empty for a site using the shared pipeline.
- `buildScript` names a script in `package.json`, and not a `jive:cicd:*` hook, which would loop.

`jive-app-github-pages create <directory> [--name <package>] [--domain <hostname>] [--skip-install]` writes a package
in this shape, with a one-page site in `src/index.html` built by Bun's HTML bundler, its `.gitignore`, a README and
its `.github/workflows/pipeline.yml`.

## What each hook does

| Hook | Behavior |
| --- | --- |
| `get-config` | Prints the validated `jive` block as JSON. |
| `build` | Runs `bun run <buildScript>` and checks it wrote `<outputDir>/index.html`. Then writes `CNAME` naming `domain`, or removes one when `domain` is null (with a warning naming what it replaced or removed), and writes an empty `.nojekyll`, which tells GitHub Pages the branch needs no Jekyll build. Jekyll would otherwise leave out every file and folder starting with `_`, such as Astro's `_astro/` ([Jekyll](https://docs.github.com/en/pages/setting-up-a-github-pages-site-with-jekyll/about-github-pages-and-jekyll)). |
| `audit` | Checks the site has `index.html`, `.nojekyll`, and a `CNAME` exactly when `domain` is set, naming it. Replace this script to run the site's own checks as well. |
| `deploy:plan` | Plans a deploy (`{"deploy":true,"url":…}`) to where the site is served: `https://<domain>/` once the domain answers over https with a valid certificate, `http://<domain>/` before (GitHub Pages issues the certificate only after the domain's DNS points at it), or `https://<owner>.github.io/<repository>/` without a domain. |
| `upload-artifacts` | Nothing; the pipeline's artifact already carries `outputDir`. |
| `deploy` | Checks the site again, packs `outputDir`, signs in to Jive with the job's GitHub Actions ID token, uploads the archive and has Jive publish it. Then it asks every 5 seconds whether GitHub Pages serves the published commit, for at most 10 minutes, and fails with GitHub's reason when the build fails. |

## Publishing through Jive

Jive's shared pipeline gives its jobs an ID token and the checkout's read access (`id-token: write`, `contents: read`)
and nothing more, and a package extending this abstract needs no secret. The deploy hands Jive the built site. Jive
publishes it through the organization's GitHub connection, writing `gh-pages` as one commit on top of what it held, so
no job holds a credential that can push.

- **The session stays in the deploy's process.** The ID token is exchanged for a Jive session (`pipelineSessions:signIn`),
  which is written to no file and no log.
- **The deploy names no site.** Jive publishes the site of the repository whose job asks, from a deploy job of the shared
  pipeline on `main` after a push or a manual run.
- **Jive refuses before publishing** a repository without a GitHub Pages site, one whose source isn't `gh-pages` at `/`,
  a `CNAME` that isn't the site's domain, and a branch another deploy moved meanwhile. Its reason fails the deploy.
- **An archive is at most 20 MiB.** A symlink in `outputDir` fails the deploy.

It needs the organization to have connected GitHub to Jive, and the repository to be granted `publish` on its site.

## Limitations and open questions

- **The organization grants `publish`.** A repository without the grant is refused.
- **The DNS record is not created.** `domain` makes GitHub Pages serve the site there; the record pointing the
  domain at GitHub Pages is yours to create at your DNS provider.
- **No previews.** A repository has one Pages site, so a pull request has nowhere of its own to deploy to.
- **One owner's site.** A repository named `<owner>.github.io` is the owner's own site and is served at its root;
  every other repository is served under `/<repository>/`, so a site without a domain must be built for that base
  path (Astro's `base`, Vite's `base`).

## How it is tested

This repository is a library: its own pipeline publishes it to npm and never deploys a site. `bun run
jive:cicd:audit` runs `tsc` and every test. Nothing in them reaches GitHub or Jive:

- Unit tests (`src/**/*.test.ts`) cover the manifest's rules, the site URLs, the scaffold, the deploy's sequence against
  fake modules and a test clock, packing real folders, and the client of Jive against a fake HTTP client: what each call
  sends, how each answer is read, and that no failure shows a token.
- `test/hooks.test.ts` runs the hooks through the CLI from source against the fixture site in `test/fixture`, `deploy`
  only as far as its refusal where there is no ID token, and `create` followed by the new package's own build and audit.

What only a consumer's pipeline can test: a whole deploy through Jive, and how long a real build takes.
