import { Effect, Option, Schema, SchemaIssue, pipe } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { appGithubPagesModules } from "../index";
import type { DnsRecord, DnsZone, IDomainHost } from "./interface";

/** The resources every action here targets, as `jive org <organization> on` names them. */
export const ZONE_RESOURCE = "domain-host.zone";
export const RECORD_RESOURCE = "domain-host.record";

const formatIssue = SchemaIssue.makeFormatterDefault();

const Missing = Schema.Struct({ status: Schema.Literal("missing") });

const ZoneWire = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  nameServers: Schema.Array(Schema.String),
});
const FoundZone = Schema.Union([Schema.Struct({ status: Schema.Literal("found"), resource: ZoneWire }), Missing]);

const RecordWire = Schema.Struct({
  id: Schema.String,
  zone: Schema.String,
  name: Schema.String,
  type: Schema.String,
  value: Schema.String,
  ttlSeconds: Schema.OptionFromNullOr(Schema.Number),
});
const ListedRecords = Schema.Struct({
  status: Schema.Literal("listed"),
  resources: Schema.Array(RecordWire),
});
const CreatedRecord = Schema.Struct({
  status: Schema.Literal("ready"),
  resource: RecordWire,
});
const UpdatedRecord = Schema.Union([Schema.Struct({ status: Schema.Literal("ready"), resource: RecordWire }), Missing]);

const toDnsRecord = (record: Schema.Schema.Type<typeof RecordWire>): DnsRecord => ({
  id: record.id,
  zone: record.zone,
  name: record.name,
  type: record.type,
  value: record.value,
  maybeTtlSeconds: record.ttlSeconds,
});

export class DomainHostImpl extends implementing(appGithubPagesModules.DomainHost).uses(appGithubPagesModules.JiveCli) implements IDomainHost {
  *getZone(organization: string, zone: string): EffectGen<Option.Option<DnsZone>, string> {
    const answer = yield* this.act({
      organization,
      resource: ZONE_RESOURCE,
      action: "get",
      input: { id: zone },
      schema: FoundZone,
      onCliError: (error) =>
        `Cannot read DNS zone "${zone}" in ${organization}'s domain-host (${ZONE_RESOURCE} get requires the "read" permission on "${zone}"): ${error}`,
    });
    if (answer.status === "missing") return Option.none();
    return Option.some(answer.resource);
  }

  *listRecords(organization: string, zone: string): EffectGen<ReadonlyArray<DnsRecord>, string> {
    const answer = yield* this.act({
      organization,
      resource: RECORD_RESOURCE,
      action: "list",
      input: { parent: { zone } },
      schema: ListedRecords,
      onCliError: (error) =>
        `Cannot list DNS records for zone "${zone}" in ${organization}'s domain-host (${RECORD_RESOURCE} list requires the "read" permission on "*"): ${error}`,
    });
    return answer.resources.map(toDnsRecord);
  }

  *createRecord(
    organization: string,
    spec: { readonly zone: string; readonly name: string; readonly type: string; readonly value: string },
  ): EffectGen<DnsRecord, string> {
    const answer = yield* this.act({
      organization,
      resource: RECORD_RESOURCE,
      action: "create",
      input: { spec },
      schema: CreatedRecord,
      onCliError: (error) =>
        `Cannot create DNS ${spec.type} record "${spec.name}" -> "${spec.value}" in zone "${spec.zone}" (${RECORD_RESOURCE} create requires the "write" permission on "${spec.zone}"): ${error}`,
    });
    return toDnsRecord(answer.resource);
  }

  *updateRecord(organization: string, input: { readonly id: string; readonly value: string }): EffectGen<DnsRecord, string> {
    const answer = yield* this.act({
      organization,
      resource: RECORD_RESOURCE,
      action: "update",
      input: { id: input.id, changes: { value: input.value } },
      schema: UpdatedRecord,
      onCliError: (error) =>
        `Cannot update DNS record "${input.id}" to "${input.value}" (${RECORD_RESOURCE} update requires the "write" permission on "${input.id}"): ${error}`,
    });
    if (answer.status === "missing") return yield* Effect.fail(`DNS record "${input.id}" no longer exists in ${organization}'s domain-host`);
    return toDnsRecord(answer.resource);
  }

  /** Runs one action on `domain-host` and decodes what it answered, failing on refusal or an unexpected shape. */
  private *act<S extends Schema.Top & { readonly DecodingServices: never }>(input: {
    readonly organization: string;
    readonly resource: string;
    readonly action: string;
    readonly input: object;
    readonly schema: S;
    readonly onCliError: (error: string) => string;
  }): EffectGen<S["Type"], string> {
    const jiveCli = this.dependencies.JiveCli;
    const answer = yield* pipe(
      Effect.gen(function* () {
        return yield* jiveCli.on({
          organization: input.organization,
          resource: input.resource,
          action: input.action,
          input: input.input,
        });
      }),
      Effect.mapError(input.onCliError),
    );
    return yield* pipe(
      Schema.decodeUnknownEffect(input.schema)(answer),
      Effect.mapError((e) => `${input.resource} ${input.action} answered in a shape this abstract doesn't read: ${formatIssue(e.issue)}`),
    );
  }
}
