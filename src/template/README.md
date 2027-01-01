# example-app-github-pages

A static site served by GitHub Pages. It extends `jive-abstract-app-github-pages`, whose `jive-app-github-pages` CLI
builds it and, on every push to `main`, publishes it to the `gh-pages` branch through the repository's Jive
organization (`jive org <owner> on static-site-host.site`).

- `src/index.html` is the site; `bun run build` bundles it into `dist/` with Bun's HTML bundler.
- `bun run dev` keeps `package.schema.json` current so your editor validates `package.json`.
- `bun run jive:cicd:audit` checks `package.json`, `package.schema.json`, source code, and the built site.
