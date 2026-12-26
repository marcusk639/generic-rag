import { describe, expect, it, vi } from "vitest";
import type { Logger } from "pino";
import { SharePointConnector } from "./index.js";
import type { GraphReader } from "./client.js";
import type { GraphCredentials } from "./client.js";
import { graphEndpoints } from "@rag/core";

const CREDS: GraphCredentials = {
  tenantId: "t",
  clientId: "c",
  auth: { kind: "secret", clientSecret: "s" },
  endpoints: graphEndpoints("commercial"),
  tokenExchangeAudience: "api://AzureADTokenExchange",
};

const noop = () => undefined;
const LOGGER = {
  info: noop,
  error: noop,
  warn: noop,
  debug: noop,
  child: () => LOGGER,
} as unknown as Logger;

/** A Graph reader driven by a url→json router; records every requested URL. */
class FakeGraph implements GraphReader {
  readonly calls: string[] = [];
  constructor(
    private readonly route: (url: string) => unknown,
    private readonly contentType = "application/pdf",
  ) {}

  async getJson<T>(url: string): Promise<T> {
    this.calls.push(url);
    const res = this.route(url);
    if (res === undefined) {
      throw new Error(`FakeGraph: no json route for ${url}`);
    }
    return res as T;
  }

  async getBytes(url: string): Promise<{ bytes: Buffer; contentType: string }> {
    this.calls.push(url);
    return { bytes: Buffer.from("file-bytes"), contentType: this.contentType };
  }

  /** extractSensitivityLabels responses by item id; default: no label. */
  labelFor: (itemId: string) => { status: number; body: unknown } | Error =
    () => ({
      status: 200,
      body: { value: { labels: [] } },
    });

  async postAction(url: string): Promise<{ status: number; body: unknown }> {
    this.calls.push(`POST ${url}`);
    const m = url.match(/\/items\/([^/]+)\/extractSensitivityLabels$/);
    if (!m) throw new Error(`FakeGraph: no action route for ${url}`);
    const res = this.labelFor(decodeURIComponent(m[1]!));
    if (res instanceof Error) throw res;
    return res;
  }
}

interface FileOpts {
  size?: number;
  deleted?: boolean;
}

/** Build a Graph driveItem fixture (a file, or a tombstone when deleted). */
function file(id: string, opts: FileOpts = {}): Record<string, unknown> {
  if (opts.deleted) {
    return { id, deleted: { state: "deleted" } };
  }
  return {
    id,
    name: `${id}.pdf`,
    webUrl: `https://sp.example.com/${id}`,
    lastModifiedDateTime: "2026-01-01T00:00:00.000Z",
    createdDateTime: "2025-12-01T00:00:00.000Z",
    size: opts.size ?? 1000,
    file: { mimeType: "application/pdf" },
  };
}

function makeConnector(
  config: unknown,
  route: (url: string) => unknown,
  options: { readFileLabels?: boolean } = {},
) {
  const graph = new FakeGraph(route);
  const connector = new SharePointConnector(
    config,
    CREDS,
    LOGGER,
    graph,
    options,
  );
  return { connector, graph };
}

describe("SharePointConnector", () => {
  it("validate() probes the configured site", async () => {
    const { connector, graph } = makeConnector({ siteId: "s" }, () => ({}));
    await connector.validate();
    expect(graph.calls).toContain("/sites/s");
  });

  it("enumerates EVERY document library across paginated /drives pages", async () => {
    // The site's drives span two Graph pages; the connector must follow the
    // `@odata.nextLink` or it would silently drop drives past page one.
    const route = (url: string): unknown => {
      if (url.endsWith("/sites/site1/drives")) {
        return {
          value: [
            { id: "d1", driveType: "documentLibrary" },
            { id: "d2", driveType: "documentLibrary" },
          ],
          "@odata.nextLink":
            "https://graph.microsoft.com/v1.0/sites/site1/drives?page=2",
        };
      }
      if (url.includes("drives?page=2")) {
        return { value: [{ id: "d3", driveType: "documentLibrary" }] };
      }
      // Each drive's delta yields one file then terminates.
      const m = url.match(/\/drives\/(d\d)\/root\/delta/);
      if (m) {
        return {
          value: [file(`${m[1]}f1`)],
          "@odata.deltaLink": `https://graph.microsoft.com/v1.0/delta-${m[1]}`,
        };
      }
      return undefined;
    };

    const { connector } = makeConnector({ siteId: "site1" }, route);
    const res = await connector.list({ maxItems: 50 });

    expect(res.documents.map((d) => d.externalId).sort()).toEqual([
      "d1:d1f1",
      "d2:d2f1",
      "d3:d3f1",
    ]);
    expect(res.done).toBe(true);
  });

  it("follows the delta @odata.nextLink within a single drive", async () => {
    const route = (url: string): unknown => {
      if (url.endsWith("/drives/d1/root/delta")) {
        return {
          value: [file("f1")],
          "@odata.nextLink": "https://graph.microsoft.com/v1.0/delta-d1-page2",
        };
      }
      if (url.includes("delta-d1-page2")) {
        return {
          value: [file("f2")],
          "@odata.deltaLink": "https://graph.microsoft.com/v1.0/delta-final",
        };
      }
      return undefined;
    };

    const { connector } = makeConnector({ siteId: "s", driveId: "d1" }, route);
    const res = await connector.list({ maxItems: 50 });

    expect(res.documents.map((d) => d.externalId)).toEqual(["d1:f1", "d1:f2"]);
    expect(res.done).toBe(true);
  });

  it("honors folderPath only on the explicitly targeted drive", async () => {
    const { connector, graph } = makeConnector(
      { siteId: "s", driveId: "d1", folderPath: "Marketing/2024" },
      () => ({ value: [], "@odata.deltaLink": "x" }),
    );
    await connector.list({ maxItems: 50 });

    expect(graph.calls).toContain("/drives/d1/root:/Marketing/2024:/delta");
  });

  it("skips and COUNTS oversize files instead of dropping them silently", async () => {
    const route = () => ({
      value: [file("big", { size: 1000 }), file("ok", { size: 50 })],
      "@odata.deltaLink": "x",
    });
    const { connector } = makeConnector(
      { siteId: "s", driveId: "d1", maxFileBytes: 100 },
      route,
    );
    const res = await connector.list({ maxItems: 50 });

    expect(res.documents.map((d) => d.externalId)).toEqual(["d1:ok"]);
    expect(res.skippedOversize).toBe(1);
  });

  it("surfaces delta tombstones as deletions (for chunk reconciliation)", async () => {
    const route = () => ({
      value: [file("f1"), file("del1", { deleted: true })],
      "@odata.deltaLink": "x",
    });
    const { connector } = makeConnector({ siteId: "s", driveId: "d1" }, route);
    const res = await connector.list({ maxItems: 50 });

    expect(res.documents.map((d) => d.externalId)).toEqual(["d1:f1"]);
    expect(res.deletions).toEqual(["d1:del1"]);
  });

  it("captures webUrl and source identifiers in document metadata", async () => {
    const route = () => ({
      value: [file("f1")],
      "@odata.deltaLink": "x",
    });
    const { connector } = makeConnector(
      { siteId: "site9", driveId: "d1" },
      route,
    );
    const res = await connector.list({ maxItems: 50 });

    const doc = res.documents[0]!;
    expect(doc.metadata.url).toBe("https://sp.example.com/f1");
    expect(doc.metadata.extra).toEqual({
      siteId: "site9",
      driveId: "d1",
      itemId: "f1",
    });
  });

  describe("per-source excludePaths", () => {
    function inFolder(id: string, parentPath: string) {
      return {
        ...file(id),
        parentReference: { driveId: "d1", path: parentPath },
      };
    }

    it("never downloads an item under an excluded folder, and reports it as a deletion", async () => {
      const route = () => ({
        value: [
          inFolder("sop", "/drive/root:/Procedures"),
          inFolder("client", "/drive/root:/Clients/Smith Family"),
        ],
        "@odata.deltaLink": "x",
      });
      const { connector, graph } = makeConnector(
        { siteId: "s", driveId: "d1", excludePaths: ["/clients/"] },
        route,
      );
      const res = await connector.list({ maxItems: 50 });

      expect(res.documents.map((d) => d.externalId)).toEqual(["d1:sop"]);
      // Removes any copy indexed before the exclusion was configured.
      expect(res.deletions).toEqual(["d1:client"]);
      expect(graph.calls.some((u) => u.includes("/items/client/content"))).toBe(
        false,
      );
    });

    it("applies the built-in record-content denylist even with no excludePaths configured", async () => {
      const route = () => ({
        value: [inFolder("letter", "/drive/root:/Admin/Personnel Files")],
        "@odata.deltaLink": "x",
      });
      const { connector, graph } = makeConnector(
        { siteId: "s", driveId: "d1" },
        route,
      );
      const res = await connector.list({ maxItems: 50 });
      expect(res.documents).toEqual([]);
      expect(graph.calls.some((u) => u.includes("/content"))).toBe(false);
    });

    it("refuses to fetch an excluded item by id (retry path)", async () => {
      const route = (url: string) =>
        url.includes("/items/client")
          ? inFolder("client", "/drive/root:/Clients/Jones")
          : undefined;
      const { connector, graph } = makeConnector(
        { siteId: "s", driveId: "d1", excludePaths: ["/clients/"] },
        route,
      );
      await expect(connector.fetch("d1:client")).rejects.toThrow(/excluded/i);
      expect(graph.calls.some((u) => u.includes("/content"))).toBe(false);
    });
  });
});

// Regression (B-PAGE): when the document budget filled mid-page, the rest of
// the page's files were skipped while the cursor advanced to the nextLink, so
// they were never synced. A budget-truncated page is now re-requested and the
// items already handled (`current.taken`) are skipped.
describe("SharePointConnector mid-page resume", () => {
  const PAGE1 = "/drives/d1/root/delta";
  const PAGE2 = "https://graph.microsoft.com/v1.0/delta-d1-page2";
  const FINAL = "https://graph.microsoft.com/v1.0/delta-final";

  const decodeCursor = (raw: string | null): Record<string, unknown> =>
    JSON.parse(Buffer.from(raw ?? "", "base64").toString("utf8")) as Record<
      string,
      unknown
    >;
  const deltaCalls = (calls: string[]) =>
    calls.filter((u) => u.includes("delta"));

  /** Drain list() until done, collecting every externalId it returns. */
  async function drain(connector: SharePointConnector, maxItems: number) {
    const ids: string[] = [];
    const deletions: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 20; i++) {
      const res = await connector.list({ cursor, maxItems });
      ids.push(...res.documents.map((d) => d.externalId));
      deletions.push(...(res.deletions ?? []));
      cursor = res.nextCursor;
      if (res.done) return { ids, deletions, cursor };
    }
    throw new Error("did not drain");
  }

  it("(a) re-requests the same page until consumed, then advances; nothing lost or duplicated", async () => {
    const page1 = ["f1", "f2", "f3", "f4", "f5", "f6"].map((id) => file(id));
    const route = (url: string): unknown => {
      if (url === PAGE1) return { value: page1, "@odata.nextLink": PAGE2 };
      if (url === PAGE2)
        return { value: [file("f7")], "@odata.deltaLink": FINAL };
      return undefined;
    };
    const { connector, graph } = makeConnector(
      { siteId: "s", driveId: "d1" },
      route,
    );

    const first = await connector.list({ maxItems: 2 });
    expect(first.documents.map((d) => d.externalId)).toEqual([
      "d1:f1",
      "d1:f2",
    ]);
    expect(decodeCursor(first.nextCursor).current).toEqual({
      driveId: "d1",
      next: null,
      taken: ["f1@2026-01-01T00:00:00.000Z", "f2@2026-01-01T00:00:00.000Z"],
    });

    const second = await connector.list({
      cursor: first.nextCursor,
      maxItems: 2,
    });
    expect(second.documents.map((d) => d.externalId)).toEqual([
      "d1:f3",
      "d1:f4",
    ]);
    expect(second.nextCursor).not.toBe(first.nextCursor);

    const third = await connector.list({
      cursor: second.nextCursor,
      maxItems: 2,
    });
    // Page 1 ends exactly at the budget: it is fully consumed, so the cursor
    // advances to the nextLink with `taken` reset, and the budget stops here.
    expect(third.documents.map((d) => d.externalId)).toEqual([
      "d1:f5",
      "d1:f6",
    ]);
    expect(third.done).toBe(false);
    expect(decodeCursor(third.nextCursor).current).toEqual({
      driveId: "d1",
      next: PAGE2,
    });

    const fourth = await connector.list({
      cursor: third.nextCursor,
      maxItems: 2,
    });
    expect(fourth.documents.map((d) => d.externalId)).toEqual(["d1:f7"]);
    expect(fourth.done).toBe(true);
    expect(deltaCalls(graph.calls)).toEqual([PAGE1, PAGE1, PAGE1, PAGE2]);
  });

  it("(b) survives Graph returning the re-requested page in a different order", async () => {
    let served = 0;
    const ids = ["f1", "f2", "f3", "f4", "f5"];
    const route = (url: string): unknown => {
      if (url !== PAGE1) return undefined;
      served++;
      const order = served % 2 === 0 ? [...ids].reverse() : ids;
      return { value: order.map((id) => file(id)), "@odata.deltaLink": FINAL };
    };
    const { connector } = makeConnector({ siteId: "s", driveId: "d1" }, route);

    const { ids: got } = await drain(connector, 2);

    expect([...got].sort()).toEqual(ids.map((id) => `d1:${id}`));
    expect(new Set(got).size).toBe(got.length);
  });

  it("(c) does not store the deltaLink until a truncated final page is consumed", async () => {
    const route = (url: string): unknown =>
      url === PAGE1
        ? {
            value: [file("f1"), file("f2"), file("f3")],
            "@odata.deltaLink": FINAL,
          }
        : undefined;
    const { connector } = makeConnector({ siteId: "s", driveId: "d1" }, route);

    const first = await connector.list({ maxItems: 2 });
    expect(first.done).toBe(false);
    expect(decodeCursor(first.nextCursor).deltas).toEqual({});

    const second = await connector.list({
      cursor: first.nextCursor,
      maxItems: 2,
    });
    expect(second.documents.map((d) => d.externalId)).toEqual(["d1:f3"]);
    expect(second.done).toBe(true);
    const final = decodeCursor(second.nextCursor);
    expect(final.deltas).toEqual({ d1: FINAL });
    expect(final.current).toBeNull();
  });

  it("(d) reports tombstones on a truncated page, and only once", async () => {
    const route = (url: string): unknown =>
      url === PAGE1
        ? {
            value: [
              file("f1"),
              file("f2"),
              file("gone1", { deleted: true }),
              file("f3"),
              file("gone2", { deleted: true }),
            ],
            "@odata.deltaLink": FINAL,
          }
        : undefined;
    const { connector } = makeConnector({ siteId: "s", driveId: "d1" }, route);

    const first = await connector.list({ maxItems: 2 });
    expect(first.documents.map((d) => d.externalId)).toEqual([
      "d1:f1",
      "d1:f2",
    ]);
    expect(first.deletions).toEqual(["d1:gone1", "d1:gone2"]);

    const second = await connector.list({
      cursor: first.nextCursor,
      maxItems: 2,
    });
    expect(second.documents.map((d) => d.externalId)).toEqual(["d1:f3"]);
    expect(second.deletions).toEqual([]);
    expect(second.done).toBe(true);
  });

  // Review F-81fbfa: a re-requested delta page reports each item's CURRENT
  // state. An already-handled item edited before the re-request must be
  // ingested again at its new version — the deltaLink saved once the page is
  // consumed already covers that edit, so skipping it would lose it for good.
  it("(f) re-ingests an already-handled item edited before the page is re-requested", async () => {
    const version: Record<string, string> = {};
    const route = (url: string): unknown => {
      if (url !== PAGE1) return undefined;
      return {
        value: ["f1", "f2", "f3", "f4"].map((id) => ({
          ...file(id),
          lastModifiedDateTime: version[id] ?? "2026-01-01T00:00:00.000Z",
        })),
        "@odata.deltaLink": FINAL,
      };
    };
    const { connector } = makeConnector({ siteId: "s", driveId: "d1" }, route);

    const first = await connector.list({ maxItems: 2 });
    expect(first.documents.map((d) => d.externalId)).toEqual([
      "d1:f1",
      "d1:f2",
    ]);

    version.f1 = "2026-02-02T00:00:00.000Z"; // f1 edited upstream
    const second = await connector.list({
      cursor: first.nextCursor,
      maxItems: 2,
    });
    expect(second.documents.map((d) => d.externalId)).toEqual([
      "d1:f1",
      "d1:f3",
    ]);
    expect(second.documents[0]!.modifiedAt).toBe("2026-02-02T00:00:00.000Z");

    const third = await connector.list({
      cursor: second.nextCursor,
      maxItems: 2,
    });
    // f2 (unchanged) is still skipped; only f4 remains.
    expect(third.documents.map((d) => d.externalId)).toEqual(["d1:f4"]);
    expect(third.done).toBe(true);
  });

  it("(e) accepts a pre-existing cursor with no `taken` field", async () => {
    const route = (url: string): unknown =>
      url === PAGE2
        ? { value: [file("f9")], "@odata.deltaLink": FINAL }
        : undefined;
    const { connector } = makeConnector({ siteId: "s", driveId: "d1" }, route);
    const legacy = Buffer.from(
      JSON.stringify({
        drives: [],
        current: { driveId: "d1", next: PAGE2 },
        deltas: {},
      }),
      "utf8",
    ).toString("base64");

    const res = await connector.list({ cursor: legacy, maxItems: 2 });

    expect(res.documents.map((d) => d.externalId)).toEqual(["d1:f9"]);
    expect(res.done).toBe(true);
  });
});

describe("SharePointConnector — file sensitivity labels", () => {
  const route = (url: string): unknown =>
    url.endsWith("/drives/d1/root/delta")
      ? {
          value: [file("f1"), file("f2"), file("f3"), file("f4")],
          "@odata.deltaLink": "https://graph.microsoft.com/v1.0/delta-final",
        }
      : undefined;
  const GUID = "5feba255-812e-446a-ac59-a7044ef827b5";
  const TENANT = "fed495cb-8c27-41ea-8749-00b0a084bc3d";

  it("does not call Graph for labels unless the source reads file labels", async () => {
    const { connector, graph } = makeConnector(
      { siteId: "s", driveId: "d1" },
      route,
    );
    const res = await connector.list({ maxItems: 50 });
    expect(graph.calls.some((c) => c.startsWith("POST"))).toBe(false);
    expect(res.documents.every((d) => d.fileLabel === undefined)).toBe(true);
  });

  it("attaches each file's reading, and never downloads a file whose label is unreadable or protected", async () => {
    const { connector, graph } = makeConnector(
      { siteId: "s", driveId: "d1", labelTenantId: TENANT },
      route,
      { readFileLabels: true },
    );
    graph.labelFor = (id) =>
      ({
        f1: {
          status: 200,
          body: {
            value: { labels: [{ sensitivityLabelId: GUID, tenantId: TENANT }] },
          },
        },
        f2: { status: 200, body: { value: { labels: [] } } },
        f3: {
          status: 423,
          body: { error: { code: "fileDecryptionNotSupported" } },
        },
        f4: new Error("timeout"),
      })[id]!;
    const res = await connector.list({ maxItems: 50 });
    const byId = new Map(res.documents.map((d) => [d.externalId, d]));

    expect(byId.get("d1:f1")?.fileLabel).toEqual({
      status: "labelled",
      externalIds: [GUID],
      protection: "unknown",
    });
    expect(byId.get("d1:f2")?.fileLabel).toEqual({ status: "unlabelled" });
    expect(byId.get("d1:f3")?.fileLabel).toEqual({
      status: "protected",
      reason: "fileDecryptionNotSupported",
    });
    expect(byId.get("d1:f4")?.fileLabel).toEqual({
      status: "unreadable",
      reason: "Error",
    });
    const downloads = graph.calls.filter((c) => c.endsWith("/content"));
    expect(downloads).toEqual([
      "/drives/d1/items/f1/content",
      "/drives/d1/items/f2/content",
    ]);
    expect(byId.get("d1:f3")?.content.byteLength).toBe(0);
  });

  it("with no usable tenant id, refuses every labelled file without downloading it", async () => {
    const { connector, graph } = makeConnector(
      { siteId: "s", driveId: "d1" }, // CREDS.tenantId is not a GUID
      route,
      { readFileLabels: true },
    );
    graph.labelFor = () => ({
      status: 200,
      body: {
        value: { labels: [{ sensitivityLabelId: GUID, tenantId: TENANT }] },
      },
    });
    const res = await connector.list({ maxItems: 50 });
    expect(res.documents[0]?.fileLabel).toEqual({
      status: "unreadable",
      reason: "tenantNotConfigured",
    });
    expect(graph.calls.filter((c) => c.endsWith("/content"))).toEqual([]);
  });

  it("reads the label on a single-document fetch too (the retry path)", async () => {
    const { connector, graph } = makeConnector(
      { siteId: "s", driveId: "d1" },
      (url) => (url.endsWith("/drives/d1/items/f9") ? file("f9") : undefined),
      { readFileLabels: true },
    );
    const doc = await connector.fetch("d1:f9");
    expect(doc.fileLabel).toEqual({ status: "unlabelled" });
    expect(graph.calls).toContain(
      "POST /drives/d1/items/f9/extractSensitivityLabels",
    );
  });
});

// Hand-written Graph fixtures (B0 has not run; see permissions.test.ts).
describe("SharePointConnector permissions (D-39)", () => {
  const ACL_TENANT = "11111111-1111-4111-8111-111111111111";
  const ACL_USER = "22222222-2222-4222-8222-222222222222";
  const ACL_GROUP = "33333333-3333-4333-8333-333333333333";
  const ACL_CREDS: GraphCredentials = { ...CREDS, tenantId: ACL_TENANT };
  const SITE_URL = "https://contoso.sharepoint.com/sites/finance";

  const permissionsBody = {
    value: [
      { id: "p1", roles: ["read"], grantedToV2: { user: { id: ACL_USER } } },
      { id: "p2", roles: ["read"], grantedToV2: { siteGroup: { id: "4" } } },
    ],
  };
  const route = (url: string): unknown => {
    if (url.endsWith("/drives/d1/root/delta")) {
      return {
        value: [file("f1")],
        "@odata.deltaLink": "https://graph.microsoft.com/v1.0/delta-d1",
      };
    }
    if (url.endsWith("/drives/d1/items/f1/permissions")) return permissionsBody;
    if (url.endsWith("/drives/d1/items/f1")) return file("f1");
    if (url.startsWith("/sites/s?")) return { webUrl: SITE_URL };
    return undefined;
  };

  function aclConnector(
    options: { readPermissions?: boolean },
    r: (url: string) => unknown = route,
  ) {
    const graph = new FakeGraph(r);
    const expanded: [string, number][] = [];
    const connector = new SharePointConnector(
      { siteId: "s", driveId: "d1" },
      ACL_CREDS,
      LOGGER,
      graph,
      {
        ...options,
        siteGroups: {
          async expand(siteWebUrl, groupId) {
            expanded.push([siteWebUrl, groupId]);
            return [`group:${ACL_GROUP}`];
          },
        },
      },
    );
    return { connector, graph, expanded };
  }

  it("readPermissions off leaves acl undefined", async () => {
    const { connector, graph } = aclConnector({});
    const res = await connector.list({ maxItems: 50 });
    expect(res.documents).toHaveLength(1);
    expect(res.documents[0]).not.toHaveProperty("acl");
    expect(graph.calls.some((c) => c.endsWith("/permissions"))).toBe(false);
  });

  it("readPermissions on sets each document's acl from its permissions", async () => {
    const { connector, expanded } = aclConnector({ readPermissions: true });
    const res = await connector.list({ maxItems: 50 });
    expect(res.documents[0]?.acl).toEqual({
      kind: "resolved",
      principals: [`group:${ACL_GROUP}`, `user:${ACL_USER}`],
    });
    expect(expanded).toEqual([[SITE_URL, 4]]);
  });

  it("reads the site URL once per connector and never caches a failure", async () => {
    let siteFails = true;
    const graph = new FakeGraph((url) => {
      if (url.startsWith("/sites/s?")) {
        if (siteFails) throw new Error("boom");
        return { webUrl: SITE_URL };
      }
      return route(url);
    });
    const connector = new SharePointConnector(
      { siteId: "s", driveId: "d1" },
      ACL_CREDS,
      LOGGER,
      graph,
      { readPermissions: true, siteGroups: { expand: async () => [] } },
    );
    expect(await connector.readAcl("d1:f1")).toEqual({
      kind: "unreadable",
      reason: "siteUrlUnavailable",
    });
    siteFails = false;
    await connector.readAcl("d1:f1");
    await connector.readAcl("d1:f1");
    expect(graph.calls.filter((c) => c.startsWith("/sites/s?"))).toHaveLength(
      2,
    );
  });

  it("a permission read failure stores the document unreadable but still ingests it", async () => {
    const { connector } = aclConnector({ readPermissions: true }, (url) =>
      url.endsWith("/permissions") ? undefined : route(url),
    );
    const res = await connector.list({ maxItems: 50 });
    expect(res.documents[0]?.acl).toEqual({
      kind: "unreadable",
      reason: "error",
    });
    expect(res.documents[0]?.content.toString()).toBe("file-bytes");
  });

  it("the single-document fetch reads the acl too", async () => {
    const { connector } = aclConnector({ readPermissions: true });
    const doc = await connector.fetch("d1:f1");
    expect(doc.acl?.kind).toBe("resolved");
  });

  it("readAcl fetches permissions without downloading content", async () => {
    const { connector, graph } = aclConnector({});
    const getBytes = vi.spyOn(graph, "getBytes");
    const postAction = vi.spyOn(graph, "postAction");
    expect(await connector.readAcl("d1:f1")).toEqual({
      kind: "resolved",
      principals: [`group:${ACL_GROUP}`, `user:${ACL_USER}`],
    });
    expect(getBytes).not.toHaveBeenCalled();
    expect(postAction).not.toHaveBeenCalled();
    expect(graph.calls.some((c) => c.endsWith("/content"))).toBe(false);
  });

  it("readAcl on a malformed external id is unreadable, not a throw", async () => {
    const { connector, graph } = aclConnector({});
    expect(await connector.readAcl("no-separator")).toEqual({
      kind: "unreadable",
      reason: "invalidExternalId",
    });
    expect(graph.calls).toEqual([]);
  });

  it("refuses readPermissions when the tenant id is not a GUID", () => {
    expect(
      () =>
        new SharePointConnector(
          { siteId: "s" },
          CREDS,
          LOGGER,
          new FakeGraph(() => undefined),
          { readPermissions: true },
        ),
    ).toThrow(/tenant/);
  });

  it("enforcePermissions in the source config turns permission reads on", async () => {
    const graph = new FakeGraph(route);
    const connector = new SharePointConnector(
      { siteId: "s", driveId: "d1", enforcePermissions: true },
      ACL_CREDS,
      LOGGER,
      graph,
      { siteGroups: { expand: async () => [] } },
    );
    const res = await connector.list({ maxItems: 50 });
    expect(res.documents[0]?.acl?.kind).toBe("resolved");
  });

  it("rejects a non-boolean enforcePermissions", () => {
    expect(
      () =>
        new SharePointConnector(
          { siteId: "s", enforcePermissions: "yes" },
          ACL_CREDS,
          LOGGER,
          new FakeGraph(() => undefined),
        ),
    ).toThrow(/invalid SharePoint config/);
  });
});
