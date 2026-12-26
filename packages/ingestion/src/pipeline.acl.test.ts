import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AclReading } from "@rag/core";
import { runIngestion } from "./pipeline.js";
import { makeConnector, makeDeps, OPTS } from "./pipeline.test-harness.js";

// Mock the @rag/db sinks (same set as pipeline.label-gate.test.ts).
const { upsertDocumentMock, logIngestEventMock } = vi.hoisted(() => ({
  upsertDocumentMock: vi.fn(),
  logIngestEventMock: vi.fn(),
}));

vi.mock("@rag/db", () => ({
  updateSourceCursor: vi.fn().mockResolvedValue(undefined),
  upsertDocument: upsertDocumentMock,
  replaceChunks: vi.fn().mockResolvedValue(undefined),
  documentHasChunks: vi.fn().mockResolvedValue(true),
  documentHasStorage: vi.fn().mockResolvedValue(true),
  deleteDocumentByExternalId: vi
    .fn()
    .mockResolvedValue({ deleted: true, storageKey: null }),
  setDocumentStorage: vi.fn().mockResolvedValue(undefined),
  logIngestEvent: logIngestEventMock,
  clearDocumentStorage: vi.fn().mockResolvedValue({ storageKey: null }),
  invalidateDocumentContentHash: vi.fn().mockResolvedValue(undefined),
  listRetryableIngestFailures: vi.fn().mockResolvedValue([]),
}));

beforeEach(() => {
  vi.clearAllMocks();
  upsertDocumentMock.mockResolvedValue({ id: "doc-1", contentChanged: true });
  logIngestEventMock.mockResolvedValue(undefined);
});

function oneDoc(acl?: AclReading) {
  const { connector } = makeConnector([
    { documents: ["d1"], nextCursor: null, done: true },
  ]);
  if (acl) {
    const list = connector.list.bind(connector);
    connector.list = (async (opts: never) => {
      const page = await list(opts);
      return {
        ...page,
        documents: page.documents.map((d) => ({ ...d, acl })),
      };
    }) as typeof connector.list;
  }
  return connector;
}

describe("pipeline document ACL (D-39)", () => {
  it("passes the connector's ACL reading to upsertDocument", async () => {
    const acl: AclReading = {
      kind: "resolved",
      principals: ["user:11111111-1111-1111-1111-111111111111"],
    };
    const deps = makeDeps();
    await runIngestion("src", oneDoc(acl), null, OPTS, deps);
    expect(upsertDocumentMock).toHaveBeenCalledWith(
      deps.db,
      expect.objectContaining({ acl }),
      expect.anything(),
    );
  });

  it("passes an unreadable reading through unchanged", async () => {
    const acl: AclReading = { kind: "unreadable", reason: "timeout" };
    const deps = makeDeps();
    await runIngestion("src", oneDoc(acl), null, OPTS, deps);
    expect(upsertDocumentMock.mock.calls[0]![1].acl).toEqual(acl);
  });

  it("sends no acl when the connector read none", async () => {
    const deps = makeDeps();
    await runIngestion("src", oneDoc(), null, OPTS, deps);
    expect(upsertDocumentMock.mock.calls[0]![1].acl).toBeUndefined();
  });

  it("takes the ACL read marker before each connector.list and hands it to upsertDocument", async () => {
    const order: string[] = [];
    const marker = vi.fn(async () => {
      order.push("marker");
      return `2026-12-25T00:00:0${marker.mock.calls.length}.000000Z`;
    });
    const { connector } = makeConnector([
      { documents: ["d1"], nextCursor: "c1", done: false },
      { documents: ["d2"], nextCursor: null, done: true },
    ]);
    const list = connector.list.bind(connector);
    connector.list = (async (opts: never) => {
      order.push("list");
      return list(opts);
    }) as typeof connector.list;
    const deps = { ...makeDeps(), aclReadMarker: marker };

    await runIngestion("src", connector, null, OPTS, deps);

    expect(order).toEqual(["marker", "list", "marker", "list"]);
    expect(
      upsertDocumentMock.mock.calls.map((c) => c[1].aclReadStartedAt),
    ).toEqual(["2026-12-25T00:00:01.000000Z", "2026-12-25T00:00:02.000000Z"]);
  });

  it("sends no marker when none is configured", async () => {
    await runIngestion("src", oneDoc(), null, OPTS, makeDeps());
    expect(upsertDocumentMock.mock.calls[0]![1]).not.toHaveProperty(
      "aclReadStartedAt",
    );
  });
});
