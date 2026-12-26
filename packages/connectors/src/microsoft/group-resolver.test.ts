import { describe, expect, it, vi } from "vitest";
import { GroupResolutionError, graphEndpoints } from "@rag/core";
import { createGraphGroupResolver } from "./group-resolver.js";

const TENANT = "72f988bf-86f1-41af-91ab-2d7cd011db47";
const OID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const BASE = "https://graph.microsoft.com/v1.0";
const ENDPOINTS = graphEndpoints("commercial");

/** A deterministic GUID for group n. */
function groupId(n: number): string {
  return `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

interface FakeGraph {
  fetch: typeof fetch;
  calls: { url: string; auth: string | null }[];
}

/**
 * A fake Graph: `/users/{oid}` answers `userType`, and `transitiveMemberOf`
 * pages through `groups` `pageSize` at a time via `@odata.nextLink`.
 */
function fakeGraph(opts: {
  userType?: string | null;
  groups?: string[];
  pageSize?: number;
  extra?: unknown[];
  status?: number;
  userStatus?: number;
}): FakeGraph {
  const calls: FakeGraph["calls"] = [];
  const groups = opts.groups ?? [];
  const pageSize = opts.pageSize ?? 100;
  const impl = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const auth = new Headers(init?.headers).get("authorization");
    calls.push({ url, auth });
    if (opts.status) return json({ error: { code: "x" } }, opts.status);
    const u = new URL(url);
    if (u.pathname === `/v1.0/users/${OID}`) {
      if (opts.userStatus) return json({ error: {} }, opts.userStatus);
      return json({
        userType: "userType" in opts ? opts.userType : "Member",
      });
    }
    if (u.pathname === `/v1.0/users/${OID}/transitiveMemberOf`) {
      const skip = Number(u.searchParams.get("$skiptoken") ?? "0");
      const page = groups.slice(skip, skip + pageSize).map((id) => ({
        "@odata.type": "#microsoft.graph.group",
        id,
      }));
      const next = skip + pageSize;
      return json({
        value: skip === 0 ? [...(opts.extra ?? []), ...page] : page,
        ...(next < groups.length
          ? {
              "@odata.nextLink": `${BASE}/users/${OID}/transitiveMemberOf?$select=id&$top=999&$skiptoken=${next}`,
            }
          : {}),
      });
    }
    return json({}, 404);
  };
  return { fetch: vi.fn(impl) as unknown as typeof fetch, calls };
}

function build(graph: FakeGraph, extra: { now?: () => number } = {}) {
  const provider = vi.fn(async (_scope: string) => "access-token");
  const resolver = createGraphGroupResolver(provider, ENDPOINTS, {
    cacheSeconds: 300,
    tenantId: TENANT,
    fetch: graph.fetch,
    ...extra,
  });
  return { resolver, provider };
}

describe("createGraphGroupResolver", () => {
  it("resolves 250 groups across three pages", async () => {
    const ids = Array.from({ length: 250 }, (_, i) => groupId(i + 1));
    const graph = fakeGraph({ groups: ids, pageSize: 100 });
    const { resolver, provider } = build(graph);

    const facts = await resolver.resolve(OID);

    expect(facts.groupIds).toHaveLength(250);
    expect(new Set(facts.groupIds)).toEqual(new Set(ids));
    expect(facts).toMatchObject({ tenantMember: true, tenantId: TENANT });
    const pages = graph.calls.filter((c) =>
      c.url.includes("/transitiveMemberOf"),
    );
    expect(pages).toHaveLength(3);
    expect(pages[0]!.url).toBe(
      `${BASE}/users/${OID}/transitiveMemberOf?$select=id&$top=999`,
    );
    expect(graph.calls.every((c) => c.auth === "Bearer access-token")).toBe(
      true,
    );
    expect(provider).toHaveBeenCalledWith(ENDPOINTS.graphScope);
  });

  it("keeps only groups: directory roles and administrative units are dropped", async () => {
    const graph = fakeGraph({
      groups: [groupId(1)],
      extra: [
        { "@odata.type": "#microsoft.graph.directoryRole", id: groupId(90) },
        {
          "@odata.type": "#microsoft.graph.administrativeUnit",
          id: groupId(91),
        },
      ],
    });
    const { resolver } = build(graph);
    expect((await resolver.resolve(OID)).groupIds).toEqual([groupId(1)]);
  });

  it("fails closed with GroupResolutionError on a 503", async () => {
    const { resolver } = build(fakeGraph({ status: 503 }));
    await expect(resolver.resolve(OID)).rejects.toBeInstanceOf(
      GroupResolutionError,
    );
  });

  it("fails closed when Graph cannot be reached at all", async () => {
    const failing = vi.fn(async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    const { resolver } = build({ fetch: failing, calls: [] });
    await expect(resolver.resolve(OID)).rejects.toBeInstanceOf(
      GroupResolutionError,
    );
  });

  it("fails closed when a later page fails (never a partial set)", async () => {
    const ids = Array.from({ length: 150 }, (_, i) => groupId(i + 1));
    const graph = fakeGraph({ groups: ids });
    let pages = 0;
    const flaky = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).includes("$skiptoken") && ++pages === 1) {
          return json({ error: {} }, 504);
        }
        return graph.fetch(input, init);
      },
    ) as unknown as typeof fetch;
    const { resolver } = build({ fetch: flaky, calls: [] });
    await expect(resolver.resolve(OID)).rejects.toBeInstanceOf(
      GroupResolutionError,
    );
  });

  it("fails closed when the token cannot be acquired", async () => {
    const graph = fakeGraph({ groups: [groupId(1)] });
    const resolver = createGraphGroupResolver(
      async () => {
        throw new Error("msal down");
      },
      ENDPOINTS,
      { cacheSeconds: 300, tenantId: TENANT, fetch: graph.fetch },
    );
    await expect(resolver.resolve(OID)).rejects.toBeInstanceOf(
      GroupResolutionError,
    );
    expect(graph.calls).toHaveLength(0);
  });

  it("refuses an off-domain nextLink without sending the token there", async () => {
    const calls: string[] = [];
    const evil = vi.fn(async (input: string | URL | Request) => {
      calls.push(String(input));
      if (String(input).includes("/transitiveMemberOf")) {
        return json({
          value: [{ "@odata.type": "#microsoft.graph.group", id: groupId(1) }],
          "@odata.nextLink": "https://attacker.example/steal",
        });
      }
      return json({ userType: "Member" });
    }) as unknown as typeof fetch;
    const { resolver } = build({ fetch: evil, calls: [] });
    await expect(resolver.resolve(OID)).rejects.toBeInstanceOf(
      GroupResolutionError,
    );
    expect(calls.some((c) => c.startsWith("https://attacker.example"))).toBe(
      false,
    );
  });

  it("fails closed on a malformed body or a non-GUID group id", async () => {
    const bad = fakeGraph({ groups: ["not-a-guid"] });
    await expect(build(bad).resolver.resolve(OID)).rejects.toBeInstanceOf(
      GroupResolutionError,
    );
    const shapeless = vi.fn(async (input: string | URL | Request) =>
      String(input).includes("/transitiveMemberOf")
        ? json({ value: "nope" })
        : json({ userType: "Member" }),
    ) as unknown as typeof fetch;
    await expect(
      build({ fetch: shapeless, calls: [] }).resolver.resolve(OID),
    ).rejects.toBeInstanceOf(GroupResolutionError);
  });

  it("refuses a non-GUID object id without calling Graph", async () => {
    const graph = fakeGraph({});
    const { resolver } = build(graph);
    await expect(resolver.resolve("../../groups")).rejects.toBeInstanceOf(
      GroupResolutionError,
    );
    expect(graph.calls).toHaveLength(0);
  });

  it("guest users get no tenant principal", async () => {
    const { resolver } = build(
      fakeGraph({ userType: "Guest", groups: [groupId(1)] }),
    );
    expect(await resolver.resolve(OID)).toEqual({
      groupIds: [groupId(1)],
      tenantMember: false,
      tenantId: TENANT,
      resolvedAt: expect.any(Number),
    });
  });

  it("an unknown or missing userType is not a tenant member", async () => {
    for (const userType of [null, "Contractor"]) {
      const { resolver } = build(fakeGraph({ userType, groups: [] }));
      expect((await resolver.resolve(OID)).tenantMember).toBe(false);
    }
  });

  it("a caller absent from the directory (404) has no groups and no tenant", async () => {
    const graph = fakeGraph({ userStatus: 404, groups: [groupId(1)] });
    const { resolver } = build(graph);
    expect(await resolver.resolve(OID)).toEqual({
      groupIds: [],
      tenantMember: false,
      tenantId: TENANT,
      resolvedAt: expect.any(Number),
    });
    expect(graph.calls.some((c) => c.url.includes("transitiveMemberOf"))).toBe(
      false,
    );
  });

  it("serves from cache within cacheSeconds and refetches after", async () => {
    let now = 1_000_000;
    const graph = fakeGraph({ groups: [groupId(1)] });
    const { resolver } = build(graph, { now: () => now });

    await resolver.resolve(OID);
    const first = graph.calls.length;
    now += 299_000;
    await resolver.resolve(OID.toUpperCase());
    expect(graph.calls.length).toBe(first);

    now += 2_000; // 301 s after the first read
    await resolver.resolve(OID);
    expect(graph.calls.length).toBe(first * 2);
  });

  // Final review #4: an MCP session's staleness deadline is resolvedAt +
  // cacheSeconds, so a cache hit must report when Graph was read, not now.
  it("reports when the directory was read: a cache hit keeps the read's resolvedAt", async () => {
    let now = 1_000_000;
    const graph = fakeGraph({ groups: [groupId(1)] });
    const { resolver } = build(graph, { now: () => now });

    expect((await resolver.resolve(OID)).resolvedAt).toBe(1_000_000);
    now += 270_000; // 90% of the 300 s window
    expect((await resolver.resolve(OID)).resolvedAt).toBe(1_000_000);
    now += 30_000; // the entry has expired: a fresh read
    expect((await resolver.resolve(OID)).resolvedAt).toBe(1_300_000);
  });

  it("never caches a failure", async () => {
    let fail = true;
    const graph = fakeGraph({ groups: [groupId(1)] });
    const sometimes = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) =>
        fail ? json({}, 503) : graph.fetch(input, init),
    ) as unknown as typeof fetch;
    const { resolver } = build({ fetch: sometimes, calls: [] });
    await expect(resolver.resolve(OID)).rejects.toBeInstanceOf(
      GroupResolutionError,
    );
    fail = false;
    expect((await resolver.resolve(OID)).groupIds).toEqual([groupId(1)]);
  });

  it("cacheSeconds 0 reads Graph on every call", async () => {
    const graph = fakeGraph({ groups: [groupId(1)] });
    const resolver = createGraphGroupResolver(async () => "t", ENDPOINTS, {
      cacheSeconds: 0,
      tenantId: TENANT,
      fetch: graph.fetch,
    });
    await resolver.resolve(OID);
    const first = graph.calls.length;
    await resolver.resolve(OID);
    expect(graph.calls.length).toBe(first * 2);
  });

  it("concurrent calls for one caller share a single Graph read", async () => {
    const graph = fakeGraph({ groups: [groupId(1)] });
    const { resolver } = build(graph);
    await Promise.all([resolver.resolve(OID), resolver.resolve(OID)]);
    expect(
      graph.calls.filter((c) => c.url.includes("transitiveMemberOf")),
    ).toHaveLength(1);
  });

  it("uses the configured cloud's Graph host", async () => {
    const gov = graphEndpoints("gcchigh");
    const calls: string[] = [];
    const f = vi.fn(async (input: string | URL | Request) => {
      calls.push(String(input));
      return String(input).includes("transitiveMemberOf")
        ? json({ value: [] })
        : json({ userType: "Member" });
    }) as unknown as typeof fetch;
    const resolver = createGraphGroupResolver(async () => "t", gov, {
      cacheSeconds: 300,
      tenantId: TENANT,
      fetch: f,
    });
    await resolver.resolve(OID);
    expect(
      calls.every((c) => c.startsWith("https://graph.microsoft.us/v1.0/")),
    ).toBe(true);
  });
});
