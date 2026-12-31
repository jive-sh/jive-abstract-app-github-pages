import type { Option } from "effect";
import type { EffectGen } from "effective-modules";

/** A DNS zone served by an organization's `domain-host` connector. */
export interface DnsZone {
  readonly id: string;
  readonly name: string;
  readonly nameServers: ReadonlyArray<string>;
}

/** A DNS record set (one hostname + record type inside a zone) served by an organization's `domain-host` connector. */
export interface DnsRecordSet {
  readonly id: string;
  readonly zone: string;
  readonly name: string;
  readonly type: string;
  readonly values: ReadonlyArray<string>;
  readonly maybeTtlSeconds: Option.Option<number>;
}

/**
 * The organization's `domain-host` resources (`domain-host.zone` and `domain-host.recordSet`), invoked through
 * `jive org <organization> on ...` so deploy jobs reconcile custom-domain DNS record sets under least-privilege
 * hostname+type grants without holding DNS credentials.
 */
export interface IDomainHost {
  /** Looks up one DNS zone by name, returning none if the host does not hold that zone. Requires `read` on zone `<zone>`. */
  getZone(organization: string, zone: string): EffectGen<Option.Option<DnsZone>, string>;
  /**
   * Looks up one DNS record set by `<zone>/<relativeName>/<type>` (lowercase canonical, e.g. `jive.sh/docs/cname` or
   * `jive.sh/@/a`), returning none if no records exist for that hostname and type. Requires `read` on recordSet `<id>`.
   */
  getRecordSet(organization: string, id: string): EffectGen<Option.Option<DnsRecordSet>, string>;
  /**
   * Creates a DNS record set in `zone` for relative `name` (`@` for apex) and `type`.
   * Requires `write` on recordSet `<zone>/<relativeName>/<type>` (lowercase canonical).
   */
  createRecordSet(
    organization: string,
    spec: { readonly zone: string; readonly name: string; readonly type: string; readonly values: ReadonlyArray<string> },
  ): EffectGen<DnsRecordSet, string>;
  /** Updates an existing DNS record set's values by `<zone>/<relativeName>/<type>`. Requires `write` on recordSet `<id>`. */
  updateRecordSet(organization: string, input: { readonly id: string; readonly values: ReadonlyArray<string> }): EffectGen<DnsRecordSet, string>;
}
