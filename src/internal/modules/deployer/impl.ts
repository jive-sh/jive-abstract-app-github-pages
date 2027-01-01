import { Array as Arr, Duration, Effect, Option, Result } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import type { PipelineContext } from "jive-abstract-library";
import { siteFileLimits } from "jive-resource-provider-static-site-host";
import { ABSTRACT_KEY, SITE_OUTPUT_DIR, resolvedSiteDeployTarget } from "../../public/manifest";
import { githubPagesCnameTarget } from "../../public/site-url";
import { recordSetId } from "../domain-host/impl";
import type { DnsRecordSet, DnsZone } from "../domain-host/interface";
import { appGithubPagesModules } from "../index";
import type { BuiltFile } from "../site/interface";
import type { SiteAddress, SitePublication } from "../static-site-host/interface";
import type { DeployInput, IDeployer } from "./interface";

/** How often the deploy asks whether GitHub Pages serves the published revision, and how long it waits in all. */
export const BUILD_POLL_INTERVAL = Duration.seconds(5);
export const BUILD_TIMEOUT = Duration.minutes(10);

/**
 * GitHub Pages apex IPv4 addresses
 * (https://docs.github.com/en/pages/configuring-a-custom-domain-for-your-github-pages-site/managing-a-custom-domain-for-your-github-pages-site#configuring-an-apex-domain).
 */
export const GITHUB_PAGES_APEX_IPV4: ReadonlyArray<string> = ["185.199.108.153", "185.199.109.153", "185.199.110.153", "185.199.111.153"];

/** GitHub Pages apex IPv6 addresses. */
export const GITHUB_PAGES_APEX_IPV6: ReadonlyArray<string> = ["2606:50c0:8000::153", "2606:50c0:8001::153", "2606:50c0:8002::153", "2606:50c0:8003::153"];

/** Normalizes a DNS hostname for case-insensitive comparison without trailing dots. */
export function normalizeDnsName(name: string): string {
  return name.trim().toLowerCase().replace(/\.+$/, "");
}

/**
 * Converts `domain` into its DNS name relative to `zone`: `"@"` for the zone apex, or the relative label(s)
 * (e.g. `"docs"` for `"docs.jive.sh"` in `"jive.sh"`, `"a.b"` for `"a.b.jive.sh"` in `"jive.sh"`).
 */
export function relativeDnsNameInZone(domain: string, zone: string): string {
  const normalizedZone = normalizeDnsName(zone);
  const normalizedDomain = normalizeDnsName(domain);
  if (normalizedDomain === "" || normalizedDomain === "@" || normalizedDomain === normalizedZone) return "@";
  const suffix = `.${normalizedZone}`;
  if (normalizedDomain.endsWith(suffix)) return normalizedDomain.slice(0, -suffix.length);
  return normalizedDomain;
}

/**
 * Candidate DNS zone names for `domain`, ordered most-specific first (e.g. `"docs.jive.sh"` -> `["docs.jive.sh", "jive.sh"]`),
 * stopping at 2-label parent zones. Walking suffixes via `domain-host.zone get` lets deploy jobs hold a least-privilege
 * grant scoped strictly to the target zone rather than a wildcard `*` zone-list grant.
 */
export function candidateZonesFor(domain: string): ReadonlyArray<string> {
  const labels = normalizeDnsName(domain)
    .split(".")
    .filter((label) => label.length > 0);
  const candidates: Array<string> = [];
  for (let start = 0; start <= labels.length - 2; start += 1) {
    candidates.push(labels.slice(start).join("."));
  }
  return candidates;
}

const recordSetValues = (maybeRecordSet: Option.Option<DnsRecordSet>): ReadonlyArray<string> =>
  Option.match(maybeRecordSet, { onNone: () => [], onSome: ({ values }) => values });

/**
 * The files to stage, split into calls each within what one `stageFiles` call carries (`siteFileLimits`), in the
 * site's order. Each file must fit one call on its own; `deploy` refuses a site with one that doesn't first.
 */
export function stagingBatches<File extends { readonly size: number }>(files: ReadonlyArray<File>): ReadonlyArray<ReadonlyArray<File>> {
  const batches: Array<Array<File>> = [];
  let batch: Array<File> = [];
  let bytes = 0;
  for (const file of files) {
    if (batch.length > 0 && (batch.length >= siteFileLimits.mostStagedFiles || bytes + file.size > siteFileLimits.mostStagedBytes)) {
      batches.push(batch);
      batch = [];
      bytes = 0;
    }
    batch.push(file);
    bytes += file.size;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}

/** Why the built site can't be published within `siteFileLimits`, or none. */
function limitsProblem(files: ReadonlyArray<BuiltFile>): Option.Option<string> {
  const { mostFiles, mostStagedBytes, longestPath } = siteFileLimits;
  if (files.length > mostFiles) return Option.some(`${SITE_OUTPUT_DIR} holds ${files.length} files, more than the ${mostFiles} a site may have`);
  return Option.orElse(
    Option.map(
      Arr.findFirst(files, ({ size }) => size > mostStagedBytes),
      ({ path, size }) => `${SITE_OUTPUT_DIR}/${path} is ${size} bytes, larger than the ${mostStagedBytes} a file of a site may be`,
    ),
    () =>
      Option.map(
        Arr.findFirst(files, ({ path }) => path.length > longestPath),
        ({ path }) => `${SITE_OUTPUT_DIR}/${path.slice(0, 100)}… has a path longer than the ${longestPath} characters a file of a site may have`,
      ),
  );
}

export class DeployerImpl
  extends implementing(appGithubPagesModules.Deployer).uses(
    appGithubPagesModules.Package,
    appGithubPagesModules.Site,
    appGithubPagesModules.StaticSiteHost,
    appGithubPagesModules.DomainHost,
  )
  implements IDeployer
{
  *deploy(input: DeployInput): EffectGen<void, string> {
    const { Package, Site, StaticSiteHost } = this.dependencies;
    const { context, environment } = input;
    const packageJson = yield* Package.load();
    const config = packageJson.jive[ABSTRACT_KEY];
    const maybeTarget = resolvedSiteDeployTarget(packageJson.jive.cicd);
    if (Option.isNone(maybeTarget) || maybeTarget.value.environment !== environment) {
      return yield* Effect.fail(
        `"${environment}" is not the environment this package deploys its site to${Option.isSome(maybeTarget) ? ` ("${maybeTarget.value.environment}")` : "; cicd.deploy.branches deploys nothing"}`,
      );
    }
    yield* Site.check(config);
    const built = yield* Site.blobs();
    const maybeProblem = limitsProblem(built);
    if (Option.isSome(maybeProblem)) return yield* Effect.fail(maybeProblem.value);

    const { owner, name } = context.repository;
    // Jive names an organization bound to a GitHub owner after that owner, as the shared pipeline's telemetry does.
    const site: SiteAddress = { organization: owner.toLowerCase(), site: `${owner}/${name}` };
    yield* Effect.log(`Reading what ${site.site} serves, through ${site.organization}'s static site host`);
    const served = yield* StaticSiteHost.publishedFiles(site);
    const known = new Set(served.files.map(({ sha }) => sha));
    const toStage = Arr.dedupeWith(
      built.filter(({ sha }) => !known.has(sha)),
      (left, right) => left.sha === right.sha,
    );
    const batches = stagingBatches(toStage);
    yield* Effect.log(
      `${toStage.length} of ${built.length} files in ${SITE_OUTPUT_DIR} have contents ${site.site} doesn't serve yet${batches.length > 0 ? `; staging them in ${batches.length} call${batches.length === 1 ? "" : "s"}` : ""}`,
    );
    for (const [index, batch] of batches.entries()) {
      const files: Array<{ readonly path: string; readonly bytes: Uint8Array }> = [];
      for (const { path } of batch) files.push({ path, bytes: yield* Site.contents(path) });
      yield* StaticSiteHost.stageFiles(site, files);
      yield* Effect.log(`Staged ${batch.length} files (${index + 1} of ${batches.length})`);
    }

    const revision = yield* StaticSiteHost.publish(site, {
      files: built.map(({ path, sha }) => ({ path, sha })),
      message: `Deploy ${site.site}@${context.sourceCommitSha} to ${environment}`,
      maybeExpectedHead: served.maybeHead,
    });
    yield* Effect.log(`${site.site} is published at ${revision} for ${environment}; waiting for GitHub Pages to serve it`);
    const publication = yield* this.awaitPublication(site, revision);
    if (publication.status === "failed") return yield* Effect.fail(`GitHub Pages could not build ${revision}: ${publication.reason}`);
    yield* Effect.log(`GitHub Pages serves ${revision}`);

    if (Option.isSome(config.domain)) {
      yield* this.reconcileCustomDomainDns({ organization: site.organization, repository: context.repository, domain: config.domain.value });
    }
  }

  /**
   * Reconciles DNS for a custom GitHub Pages domain through `domain-host`:
   * - For subdomains (`relativeName !== "@"`), reads `<zone>/<relativeName>/cname` via `domain-host.record-set get` and
   *   idempotently creates or updates `CNAME <relativeName> -> <owner>.github.io` (the connector enforces CNAME conflict
   *   safety server-side), failing hard on missing zones, conflicts, or permission refusals.
   * - For apex domains (`relativeName === "@"`), reads `<zone>/@/cname`, `<zone>/@/a`, and `<zone>/@/aaaa` via
   *   `domain-host.record-set get`, accepts an existing valid GitHub Pages apex setup (a flattened apex `CNAME` to
   *   `<owner>.github.io` with no `A`/`AAAA`, or the 4 GitHub Pages `A` records optionally with the 4 `AAAA` records
   *   and no `CNAME`) without mutating DNS, and fails hard with an actionable message otherwise rather than writing an
   *   invalid apex `CNAME`.
   */
  private *reconcileCustomDomainDns(input: {
    readonly organization: string;
    readonly repository: PipelineContext["repository"];
    readonly domain: string;
  }): EffectGen<void, string> {
    const { DomainHost } = this.dependencies;
    const { organization, repository, domain } = input;
    const targetHost = githubPagesCnameTarget(repository);
    const normalizedTarget = normalizeDnsName(targetHost);

    const zone = yield* this.resolveZone(organization, domain);
    const relativeName = relativeDnsNameInZone(domain, zone.name);

    if (relativeName === "@") {
      const maybeApexCname = yield* DomainHost.getRecordSet(organization, recordSetId({ zone: zone.name, name: "@", type: "CNAME" }));
      const maybeApexA = yield* DomainHost.getRecordSet(organization, recordSetId({ zone: zone.name, name: "@", type: "A" }));
      const maybeApexAaaa = yield* DomainHost.getRecordSet(organization, recordSetId({ zone: zone.name, name: "@", type: "AAAA" }));
      const cnameValues = recordSetValues(maybeApexCname);
      const aValues = recordSetValues(maybeApexA);
      const aaaaValues = recordSetValues(maybeApexAaaa);

      const hasMatchingApexCname =
        cnameValues.length === 1 &&
        Option.exists(Arr.head(cnameValues), (value) => normalizeDnsName(value) === normalizedTarget) &&
        aValues.length === 0 &&
        aaaaValues.length === 0;
      if (hasMatchingApexCname) {
        yield* Effect.log(`DNS apex CNAME ${domain} -> ${targetHost} is already configured in zone ${zone.name}`);
        return;
      }
      const normalizedA = new Set(aValues.map((value) => value.trim()));
      const normalizedAaaa = new Set(aaaaValues.map((value) => value.trim().toLowerCase()));
      const hasAllGithubIpv4 = normalizedA.size === GITHUB_PAGES_APEX_IPV4.length && GITHUB_PAGES_APEX_IPV4.every((ip) => normalizedA.has(ip));
      const hasValidIpv6 =
        normalizedAaaa.size === 0 || (normalizedAaaa.size === GITHUB_PAGES_APEX_IPV6.length && GITHUB_PAGES_APEX_IPV6.every((ip) => normalizedAaaa.has(ip)));
      if (cnameValues.length === 0 && hasAllGithubIpv4 && hasValidIpv6) {
        yield* Effect.log(`DNS apex records for ${domain} already point to GitHub Pages in zone ${zone.name}`);
        return;
      }
      return yield* Effect.fail(
        `Cannot automatically reconcile apex domain "${domain}" in zone "${zone.name}": GitHub Pages apex domains require the 4 GitHub Pages A records (${GITHUB_PAGES_APEX_IPV4.join(", ")}) or provider CNAME flattening to "${targetHost}", and automatic multi-record apex management is not supported. Configure the apex DNS records directly in your DNS provider or serve the site on a subdomain (e.g. "www.${domain}").`,
      );
    }

    const cnameId = recordSetId({ zone: zone.name, name: relativeName, type: "CNAME" });
    const maybeExistingCname = yield* DomainHost.getRecordSet(organization, cnameId);
    if (Option.isSome(maybeExistingCname)) {
      const existing = maybeExistingCname.value;
      const maybeExistingValue = Arr.head(existing.values);
      if (existing.values.length === 1 && Option.exists(maybeExistingValue, (value) => normalizeDnsName(value) === normalizedTarget)) {
        yield* Effect.log(`DNS CNAME ${domain} -> ${targetHost} is already configured in zone ${zone.name}`);
        return;
      }
      yield* Effect.log(`Updating DNS CNAME ${domain} in zone ${zone.name} from [${existing.values.join(", ")}] to ${targetHost}`);
      yield* DomainHost.updateRecordSet(organization, { id: existing.id, values: [targetHost] });
      yield* Effect.log(`Updated DNS CNAME ${domain} -> ${targetHost} in zone ${zone.name}`);
      return;
    }

    yield* Effect.log(`Creating DNS CNAME ${domain} -> ${targetHost} in zone ${zone.name}`);
    yield* DomainHost.createRecordSet(organization, { zone: zone.name, name: relativeName, type: "CNAME", values: [targetHost] });
    yield* Effect.log(`Created DNS CNAME ${domain} -> ${targetHost} in zone ${zone.name}`);
  }

  /**
   * Walks domain suffixes most-specific first via `domain-host.zone get` so a least-privilege grant on the owning zone
   * (e.g. `jive.sh`) succeeds even when narrower sub-zone probes (e.g. `docs.jive.sh`) are refused or missing. Fails
   * hard with the collected refusal(s) when no candidate zone resolves.
   */
  private *resolveZone(organization: string, domain: string): EffectGen<DnsZone, string> {
    const { DomainHost } = this.dependencies;
    const candidates = candidateZonesFor(domain);
    const refusals: Array<string> = [];
    for (const candidate of candidates) {
      const attempt = yield* Effect.result(
        Effect.gen(function* () {
          return yield* DomainHost.getZone(organization, candidate);
        }),
      );
      if (Result.isFailure(attempt)) {
        refusals.push(attempt.failure);
        continue;
      }
      if (Option.isSome(attempt.success)) return attempt.success.value;
    }
    if (refusals.length > 0) {
      return yield* Effect.fail(
        `Cannot resolve DNS zone for "${domain}" in ${organization}'s domain-host (checked ${candidates.join(", ")}): ${refusals.join("; ")}`,
      );
    }
    return yield* Effect.fail(
      `No DNS zone matching "${domain}" was found in ${organization}'s domain-host (checked ${candidates.join(", ")}). Ensure the zone exists in ${organization}'s domain-host connector and is within its reach.`,
    );
  }

  /** Asks until GitHub Pages serves `revision` or fails to build it, for at most `BUILD_TIMEOUT`. */
  private *awaitPublication(site: SiteAddress, revision: string): EffectGen<SitePublication, string> {
    const { StaticSiteHost } = this.dependencies;
    const deadline = Duration.toMillis(BUILD_TIMEOUT);
    let waited = 0;
    for (;;) {
      const publication = yield* StaticSiteHost.publication(site, revision);
      if (publication.status !== "building") return publication;
      if (waited >= deadline) return yield* Effect.fail(`GitHub Pages had not finished building ${revision} after ${Duration.format(BUILD_TIMEOUT)}`);
      yield* Effect.sleep(BUILD_POLL_INTERVAL);
      waited += Duration.toMillis(BUILD_POLL_INTERVAL);
    }
  }
}
