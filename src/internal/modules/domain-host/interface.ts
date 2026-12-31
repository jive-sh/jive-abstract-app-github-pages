import type { Option } from "effect";
import type { EffectGen } from "effective-modules";

/** A DNS zone served by an organization's `domain-host` connector. */
export interface DnsZone {
  readonly id: string;
  readonly name: string;
  readonly nameServers: ReadonlyArray<string>;
}

/** A DNS record inside a zone of an organization's `domain-host` connector. */
export interface DnsRecord {
  readonly id: string;
  readonly zone: string;
  readonly name: string;
  readonly type: string;
  readonly value: string;
  readonly maybeTtlSeconds: Option.Option<number>;
}

/**
 * The organization's `domain-host` resources (`domain-host.zone` and `domain-host.record`), invoked through
 * `jive org <organization> on ...` so deploy jobs reconcile custom-domain DNS records without holding DNS credentials.
 */
export interface IDomainHost {
  /** Looks up one DNS zone by name, returning none if the host does not hold that zone. Requires `read` on zone `<zone>`. */
  getZone(organization: string, zone: string): EffectGen<Option.Option<DnsZone>, string>;
  /** Lists every DNS record in `zone`. Requires `read` on record `*` within `zone`. */
  listRecords(organization: string, zone: string): EffectGen<ReadonlyArray<DnsRecord>, string>;
  /** Creates a DNS record in `zone`. Requires `write` on record `<zone>` (or `*`). */
  createRecord(
    organization: string,
    spec: { readonly zone: string; readonly name: string; readonly type: string; readonly value: string },
  ): EffectGen<DnsRecord, string>;
  /** Updates an existing DNS record's value. Requires `write` on record `<id>` (or `*`). */
  updateRecord(organization: string, input: { readonly id: string; readonly value: string }): EffectGen<DnsRecord, string>;
}
