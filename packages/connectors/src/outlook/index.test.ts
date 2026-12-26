import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Logger } from "pino";
import { graphEndpoints } from "@rag/core";

// Route every Graph GET through a per-test function; records requested URLs.
const graph = vi.hoisted(() => ({
  calls: [] as string[],
  route: (_url: string): unknown => undefined,
}));

vi.mock("./client.js", () => ({
  GraphClient: class {
    async getJson<T>(url: string): Promise<T> {
      graph.calls.push(url);
      const res = graph.route(url);
      if (res === undefined) throw new Error(`no route for ${url}`);
      return res as T;
    }
  },
}));

const { OutlookConnector } = await import("./index.js");

const noop = () => undefined;
const LOGGER = {
  info: noop,
  error: noop,
  warn: noop,
  debug: noop,
  child: () => LOGGER,
} as unknown as Logger;

const PAGE1 = "https://graph.microsoft.com/v1.0/users/u1/messages/delta?p=1";
const PAGE2 = "https://graph.microsoft.com/v1.0/users/u1/messages/delta?p=2";
const FINAL = "https://graph.microsoft.com/v1.0/users/u1/messages/delta?d=1";

function msg(id: string, attachments = 0) {
  return {
    id,
    subject: `subject ${id}`,
    body: { contentType: "text", content: `body ${id}` },
    lastModifiedDateTime: "2026-06-10T00:00:00.000Z",
    hasAttachments: attachments > 0,
    _attachments: attachments,
  };
}

/** Attachments endpoint: `n` file attachments for the message. */
function attachments(n: number, messageId: string) {
  return {
    value: Array.from({ length: n }, (_, i) => ({
      "@odata.type": "#microsoft.graph.fileAttachment",
      id: `a${i}`,
      name: `${messageId}-${i}.pdf`,
      contentType: "application/pdf",
      size: 3,
      contentBytes: Buffer.from("pdf").toString("base64"),
    })),
  };
}

const encode = (cursor: object): string =>
  Buffer.from(JSON.stringify(cursor), "utf8").toString("base64");
const decode = (raw: string | null): unknown =>
  raw === null ? null : JSON.parse(Buffer.from(raw, "base64").toString("utf8"));
const deltaCalls = () => graph.calls.filter((u) => u.includes("/delta"));

/** Serve `pages` keyed by URL, plus each message's attachments. */
function serve(pages: Record<string, unknown>) {
  const byId = new Map<string, number>();
  for (const page of Object.values(pages)) {
    for (const m of (page as { value: ReturnType<typeof msg>[] }).value) {
      byId.set(m.id, m._attachments);
    }
  }
  graph.route = (url: string) => {
    if (url in pages) return pages[url];
    const m = url.match(/\/messages\/([^/]+)\/attachments$/);
    if (m) return attachments(byId.get(decodeURIComponent(m[1]!)) ?? 0, m[1]!);
    return undefined;
  };
}

function makeConnector() {
  return new OutlookConnector(
    { userId: "u1" },
    {
      tenantId: "t",
      clientId: "c",
      auth: { kind: "secret", clientSecret: "s" },
      endpoints: graphEndpoints("commercial"),
      tokenExchangeAudience: "api://AzureADTokenExchange",
    },
    LOGGER,
  );
}

beforeEach(() => {
  graph.calls.length = 0;
});

// Regression (B-PAGE): when the budget filled mid-page (even mid-message,
// between a message and its attachments), the rest of the page was dropped
// while the cursor advanced to the nextLink. A budget-truncated page is now
// re-requested and the messages already handled (`taken`) are skipped.
describe("OutlookConnector mid-page resume", () => {
  it("keeps a message with all its attachments, re-requests the page, then advances", async () => {
    serve({
      [PAGE1]: {
        value: [msg("m1"), msg("m2", 2), msg("m3"), msg("m4")],
        "@odata.nextLink": PAGE2,
      },
      [PAGE2]: { value: [msg("m5")], "@odata.deltaLink": FINAL },
    });
    const connector = makeConnector();
    const start = encode({ link: PAGE1 });

    const first = await connector.list({ cursor: start, maxItems: 2 });
    expect(first.documents.map((d) => d.externalId)).toEqual([
      "m1",
      "m2",
      "m2/a0",
      "m2/a1",
    ]);
    expect(decode(first.nextCursor)).toEqual({
      link: PAGE1,
      taken: ["m1@2026-06-10T00:00:00.000Z", "m2@2026-06-10T00:00:00.000Z"],
    });
    expect(first.done).toBe(false);

    const second = await connector.list({
      cursor: first.nextCursor,
      maxItems: 2,
    });
    expect(second.documents.map((d) => d.externalId)).toEqual(["m3", "m4"]);
    expect(decode(second.nextCursor)).toEqual({ link: PAGE2 });

    const third = await connector.list({
      cursor: second.nextCursor,
      maxItems: 2,
    });
    expect(third.documents.map((d) => d.externalId)).toEqual(["m5"]);
    expect(third.done).toBe(true);
    expect(decode(third.nextCursor)).toEqual({ link: FINAL });
    expect(deltaCalls()).toEqual([PAGE1, PAGE1, PAGE2]);
  });

  it("survives Graph returning the re-requested page in a different order", async () => {
    const ids = ["m1", "m2", "m3", "m4", "m5"];
    let served = 0;
    graph.route = (url: string) => {
      if (url !== PAGE1) return undefined;
      served++;
      const order = served % 2 === 0 ? [...ids].reverse() : ids;
      return { value: order.map((id) => msg(id)), "@odata.deltaLink": FINAL };
    };
    const connector = makeConnector();

    const got: string[] = [];
    let cursor: string | null = encode({ link: PAGE1 });
    for (let i = 0; i < 10; i++) {
      const res = await connector.list({ cursor, maxItems: 2 });
      got.push(...res.documents.map((d) => d.externalId));
      cursor = res.nextCursor;
      if (res.done) break;
    }

    expect([...got].sort()).toEqual(ids);
    expect(new Set(got).size).toBe(got.length);
  });

  it("does not take the deltaLink until a truncated final page is consumed", async () => {
    serve({
      [PAGE1]: {
        value: [msg("m1"), msg("m2"), msg("m3")],
        "@odata.deltaLink": FINAL,
      },
    });
    const connector = makeConnector();

    const first = await connector.list({
      cursor: encode({ link: PAGE1 }),
      maxItems: 2,
    });
    expect(first.done).toBe(false);
    expect(decode(first.nextCursor)).toEqual({
      link: PAGE1,
      taken: ["m1@2026-06-10T00:00:00.000Z", "m2@2026-06-10T00:00:00.000Z"],
    });

    const second = await connector.list({
      cursor: first.nextCursor,
      maxItems: 2,
    });
    expect(second.documents.map((d) => d.externalId)).toEqual(["m3"]);
    expect(second.done).toBe(true);
    expect(decode(second.nextCursor)).toEqual({ link: FINAL });
  });

  // Review F-81fbfa: see the SharePoint (f) test — an already-handled message
  // edited before the page is re-requested must come back at its new version.
  it("re-ingests an already-handled message edited before the page is re-requested", async () => {
    const version: Record<string, string> = {};
    graph.route = (url: string) => {
      if (url !== PAGE1) return undefined;
      return {
        value: ["m1", "m2", "m3", "m4"].map((id) => ({
          ...msg(id),
          lastModifiedDateTime: version[id] ?? "2026-06-10T00:00:00.000Z",
        })),
        "@odata.deltaLink": FINAL,
      };
    };
    const connector = makeConnector();

    const first = await connector.list({
      cursor: encode({ link: PAGE1 }),
      maxItems: 2,
    });
    expect(first.documents.map((d) => d.externalId)).toEqual(["m1", "m2"]);

    version.m1 = "2026-07-01T00:00:00.000Z"; // m1 edited upstream
    const second = await connector.list({
      cursor: first.nextCursor,
      maxItems: 2,
    });
    expect(second.documents.map((d) => d.externalId)).toEqual(["m1", "m3"]);
    expect(second.documents[0]!.modifiedAt).toBe("2026-07-01T00:00:00.000Z");

    const third = await connector.list({
      cursor: second.nextCursor,
      maxItems: 2,
    });
    expect(third.documents.map((d) => d.externalId)).toEqual(["m4"]);
    expect(third.done).toBe(true);
  });

  it("accepts a pre-existing cursor with no `taken` field", async () => {
    serve({ [PAGE2]: { value: [msg("m9")], "@odata.deltaLink": FINAL } });

    const res = await makeConnector().list({
      cursor: encode({ link: PAGE2 }),
      maxItems: 2,
    });

    expect(res.documents.map((d) => d.externalId)).toEqual(["m9"]);
    expect(res.done).toBe(true);
  });
});
