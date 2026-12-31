import { describe, expect, test } from "bun:test";
import { Effect, Layer, Option, pipe } from "effect";
import { effunct, type EffectGen } from "effective-modules";
import { AppGithubPagesModules, appGithubPagesModules } from "../index";
import { JiveCliImpl } from "../jive-cli/impl";
import type { OrganizationAction } from "../jive-cli/interface";
import { DomainHostImpl, RECORD_RESOURCE, ZONE_RESOURCE } from "./impl";
import type { IDomainHost } from "./interface";

/** DomainHostImpl against a recording of Jive's command line: `domain-host.zone` and `domain-host.record` actions. */

const ORG = "jive-sh";

function host<A>(answers: ReadonlyArray<unknown>, use: (host: IDomainHost) => EffectGen<A, string>) {
  const asked: Array<OrganizationAction> = [];
  let remaining = answers;
  const layer = pipe(
    DomainHostImpl.Layer,
    Layer.provide(
      JiveCliImpl.mockLayer({
        *on(action: OrganizationAction): EffectGen<unknown, string> {
          asked.push(action);
          const [answer, ...rest] = remaining;
          remaining = rest;
          return answer;
        },
      }),
    ),
  );
  return pipe(
    Effect.result(
      effunct(function* (): EffectGen<A, string, AppGithubPagesModules.DomainHost> {
        return yield* use(yield* appGithubPagesModules.DomainHost);
      })(),
    ),
    Effect.provide(layer),
    Effect.map((result) => ({ result, asked })),
    Effect.runPromise,
  );
}

function refusingHost<A>(reason: string, use: (host: IDomainHost) => EffectGen<A, string>) {
  const asked: Array<OrganizationAction> = [];
  const layer = pipe(
    DomainHostImpl.Layer,
    Layer.provide(
      JiveCliImpl.mockLayer({
        *on(action: OrganizationAction): EffectGen<unknown, string> {
          asked.push(action);
          return yield* Effect.fail(reason);
        },
      }),
    ),
  );
  return pipe(
    Effect.result(
      effunct(function* (): EffectGen<A, string, AppGithubPagesModules.DomainHost> {
        return yield* use(yield* appGithubPagesModules.DomainHost);
      })(),
    ),
    Effect.provide(layer),
    Effect.map((result) => ({ result, asked })),
    Effect.runPromise,
  );
}

const onZone = (action: string, input: object): OrganizationAction => ({
  organization: ORG,
  resource: ZONE_RESOURCE,
  action,
  input,
});

const onRecord = (action: string, input: object): OrganizationAction => ({
  organization: ORG,
  resource: RECORD_RESOURCE,
  action,
  input,
});

describe("domain-host.zone", () => {
  test("getZone reads found and missing zones via domain-host.zone get", async () => {
    const zone = { id: "jive.sh", name: "jive.sh", nameServers: ["ns1.cloudflare.com", "ns2.cloudflare.com"] };
    const found = await host([{ status: "found", resource: zone }], (dns) => dns.getZone(ORG, "jive.sh"));
    expect(found.result).toEqual(expect.objectContaining({ _tag: "Success", success: Option.some(zone) }));
    expect(found.asked).toEqual([onZone("get", { id: "jive.sh" })]);

    const missing = await host([{ status: "missing" }], (dns) => dns.getZone(ORG, "docs.jive.sh"));
    expect(missing.result).toEqual(expect.objectContaining({ _tag: "Success", success: Option.none() }));
    expect(missing.asked).toEqual([onZone("get", { id: "docs.jive.sh" })]);
  });

  test("getZone fails clearly when refused, naming the required read permission", async () => {
    const { result } = await refusingHost('repository:1 has no grant of "read" on the zone "jive.sh"', (dns) => dns.getZone(ORG, "jive.sh"));
    expect(result).toEqual(
      expect.objectContaining({
        _tag: "Failure",
        failure: expect.stringContaining('domain-host.zone get requires the "read" permission on "jive.sh"'),
      }),
    );
  });
});

describe("domain-host.record", () => {
  test("listRecords sends parent.zone and decodes automatic (null) and explicit TTLs", async () => {
    const resources = [
      { id: "jive.sh/rec-1", zone: "jive.sh", name: "docs.jive.sh", type: "CNAME", value: "jive-sh.github.io", ttlSeconds: JSON.parse("null") },
      { id: "jive.sh/rec-2", zone: "jive.sh", name: "jive.sh", type: "A", value: "185.199.108.153", ttlSeconds: 300 },
    ];
    const { result, asked } = await host([{ status: "listed", resources }], (dns) => dns.listRecords(ORG, "jive.sh"));
    expect(result).toEqual(
      expect.objectContaining({
        _tag: "Success",
        success: [
          { id: "jive.sh/rec-1", zone: "jive.sh", name: "docs.jive.sh", type: "CNAME", value: "jive-sh.github.io", maybeTtlSeconds: Option.none() },
          { id: "jive.sh/rec-2", zone: "jive.sh", name: "jive.sh", type: "A", value: "185.199.108.153", maybeTtlSeconds: Option.some(300) },
        ],
      }),
    );
    expect(asked).toEqual([onRecord("list", { parent: { zone: "jive.sh" } })]);
  });

  test("createRecord sends spec and decodes the created record", async () => {
    const spec = { zone: "jive.sh", name: "docs.jive.sh", type: "CNAME", value: "jive-sh.github.io" };
    const created = { id: "jive.sh/rec-new", ...spec, ttlSeconds: JSON.parse("null") };
    const { result, asked } = await host([{ status: "ready", resource: created }], (dns) => dns.createRecord(ORG, spec));
    expect(result).toEqual(expect.objectContaining({ _tag: "Success", success: { id: "jive.sh/rec-new", ...spec, maybeTtlSeconds: Option.none() } }));
    expect(asked).toEqual([onRecord("create", { spec })]);
  });

  test("updateRecord sends id and changes.value, and fails clearly on missing or refusal", async () => {
    const base = { id: "jive.sh/rec-1", zone: "jive.sh", name: "docs.jive.sh", type: "CNAME", value: "jive-sh.github.io" };
    const { result, asked } = await host([{ status: "ready", resource: { ...base, ttlSeconds: JSON.parse("null") } }], (dns) =>
      dns.updateRecord(ORG, { id: "jive.sh/rec-1", value: "jive-sh.github.io" }),
    );
    expect(result).toEqual(expect.objectContaining({ _tag: "Success", success: { ...base, maybeTtlSeconds: Option.none() } }));
    expect(asked).toEqual([onRecord("update", { id: "jive.sh/rec-1", changes: { value: "jive-sh.github.io" } })]);

    const missing = await host([{ status: "missing" }], (dns) => dns.updateRecord(ORG, { id: "jive.sh/rec-1", value: "jive-sh.github.io" }));
    expect(missing.result).toEqual(
      expect.objectContaining({ _tag: "Failure", failure: expect.stringContaining('DNS record "jive.sh/rec-1" no longer exists') }),
    );

    const refused = await refusingHost('has no grant of "write" on the record "jive.sh/rec-1"', (dns) =>
      dns.updateRecord(ORG, { id: "jive.sh/rec-1", value: "jive-sh.github.io" }),
    );
    expect(refused.result).toEqual(
      expect.objectContaining({
        _tag: "Failure",
        failure: expect.stringContaining('domain-host.record update requires the "write" permission on "jive.sh/rec-1"'),
      }),
    );
  });

  test("fails when a connector answer does not match the expected schema", async () => {
    const { result } = await host([{ status: "bogus" }], (dns) => dns.listRecords(ORG, "jive.sh"));
    expect(result).toEqual(expect.objectContaining({ _tag: "Failure", failure: expect.stringContaining("answered in a shape this abstract doesn't read") }));
  });
});
