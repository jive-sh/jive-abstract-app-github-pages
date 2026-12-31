import { Array as Arr, Duration, Effect, Option, Result } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import type { PipelineContext } from "jive-abstract-library";
import { siteFileLimits } from "jive-resource-provider-static-site-host";
import { ABSTRACT_KEY, SITE_OUTPUT_DIR, resolvedSiteDeployTarget } from "../../public/manifest";
import { githubPagesCnameTarget } from "../../public/site-url";
import type { DnsZone } from "../domain-host/interface";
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

/** Resolves a DNS record name inside `zone` (`@`, relative label, or FQDN) to its normalized FQDN. */
export function canonicalDnsNameInZone(name: string, zone: string): string {
  const normalizedZone = normalizeDnsName(zone);
  const normalizedName = normalizeDnsName(name);
  if (normalizedName === "" || normalizedName === "@" || normalizedName === normalizedZone) return normalizedZone;
  if (normalizedName.endsWith(`.${normalizedZone}`)) return normalizedName;
  return `${normalizedName}.${normalizedZone}`;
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
   * - For subdomains (`domain !== zone.name`), idempotently creates or updates `CNAME <domain> -> <owner>.github.io`,
   *   failing hard on conflicting `A`/`AAAA` records, duplicate `CNAME` records, missing zones, or permission refusals.
   * - For apex domains (`domain === zone.name`), accepts an existing valid GitHub Pages apex setup (the 4 GitHub Pages
   *   `A` records, optionally with the 4 `AAAA` records, or a flattened apex `CNAME` to `<owner>.github.io`) without
   *   mutating DNS, and fails hard with an actionable message otherwise rather than writing an invalid apex `CNAME`.
   */
  private *reconcileCustomDomainDns(input: {
    readonly organization: string;
    readonly repository: PipelineContext["repository"];
    readonly domain: string;
  }): EffectGen<void, string> {
    const { DomainHost } = this.dependencies;
    const { organization, repository, domain } = input;
    const normalizedDomain = normalizeDnsName(domain);
    const targetHost = githubPagesCnameTarget(repository);
    const normalizedTarget = normalizeDnsName(targetHost);

    const zone = yield* this.resolveZone(organization, domain);
    const normalizedZone = normalizeDnsName(zone.name);
    const records = yield* DomainHost.listRecords(organization, zone.name);
    const atDomain = records.filter((record) => canonicalDnsNameInZone(record.name, zone.name) === normalizedDomain);
    const cnames = atDomain.filter((record) => record.type.toUpperCase() === "CNAME");
    const conflictingAddresses = atDomain.filter((record) => {
      const upper = record.type.toUpperCase();
      return upper === "A" || upper === "AAAA";
    });
    const maybeExistingCname = Arr.head(cnames);

    if (normalizedDomain === normalizedZone) {
      const hasMatchingApexCname =
        cnames.length === 1 &&
        Option.exists(maybeExistingCname, (existing) => normalizeDnsName(existing.value) === normalizedTarget) &&
        conflictingAddresses.length === 0;
      if (hasMatchingApexCname) {
        yield* Effect.log(`DNS apex CNAME ${domain} -> ${targetHost} is already configured in zone ${zone.name}`);
        return;
      }
      const aValues = new Set(atDomain.filter((record) => record.type.toUpperCase() === "A").map((record) => record.value.trim()));
      const aaaaValues = new Set(atDomain.filter((record) => record.type.toUpperCase() === "AAAA").map((record) => record.value.trim().toLowerCase()));
      const hasAllGithubIpv4 = aValues.size === GITHUB_PAGES_APEX_IPV4.length && GITHUB_PAGES_APEX_IPV4.every((ip) => aValues.has(ip));
      const hasValidIpv6 =
        aaaaValues.size === 0 || (aaaaValues.size === GITHUB_PAGES_APEX_IPV6.length && GITHUB_PAGES_APEX_IPV6.every((ip) => aaaaValues.has(ip)));
      if (cnames.length === 0 && hasAllGithubIpv4 && hasValidIpv6) {
        yield* Effect.log(`DNS apex records for ${domain} already point to GitHub Pages in zone ${zone.name}`);
        return;
      }
      return yield* Effect.fail(
        `Cannot automatically reconcile apex domain "${domain}" in zone "${zone.name}": GitHub Pages apex domains require the 4 GitHub Pages A records (${GITHUB_PAGES_APEX_IPV4.join(", ")}) or provider CNAME flattening to "${targetHost}", and automatic multi-record apex management is not supported. Configure the apex DNS records directly in your DNS provider or serve the site on a subdomain (e.g. "www.${domain}").`,
      );
    }

    if (cnames.length > 1) {
      return yield* Effect.fail(
        `Multiple CNAME records exist for "${domain}" in zone "${zone.name}" (${cnames.map(({ value }) => value).join(", ")}); remove duplicate records before deploying`,
      );
    }
    if (Option.isSome(maybeExistingCname)) {
      const existing = maybeExistingCname.value;
      if (normalizeDnsName(existing.value) === normalizedTarget) {
        yield* Effect.log(`DNS CNAME ${domain} -> ${targetHost} is already configured in zone ${zone.name}`);
        return;
      }
      yield* Effect.log(`Updating DNS CNAME ${domain} in zone ${zone.name} from ${existing.value} to ${targetHost}`);
      yield* DomainHost.updateRecord(organization, { id: existing.id, value: targetHost });
      yield* Effect.log(`Updated DNS CNAME ${domain} -> ${targetHost} in zone ${zone.name}`);
      return;
    }

    if (conflictingAddresses.length > 0) {
      const described = conflictingAddresses.map(({ type, value }) => `${type} (${value})`).join(", ");
      const plural = conflictingAddresses.length > 1;
      return yield* Effect.fail(
        `Cannot create DNS CNAME ${domain} -> ${targetHost} in zone "${zone.name}": conflicting ${described} record${plural ? "s" : ""} already exist${plural ? "" : "s"} at "${domain}". Remove the conflicting record${plural ? "s" : ""} through the product that owns ${plural ? "them" : "it"} first.`,
      );
    }

    yield* Effect.log(`Creating DNS CNAME ${domain} -> ${targetHost} in zone ${zone.name}`);
    yield* DomainHost.createRecord(organization, { zone: zone.name, name: domain, type: "CNAME", value: targetHost });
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
