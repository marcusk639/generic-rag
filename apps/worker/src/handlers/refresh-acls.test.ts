import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AclReading } from "@rag/core";
import type { WorkerDeps } from "../deps.js";
import {
  ACL_REFRESH_PAGE_SIZE,
  handleRefreshAcls,
  handleRefreshAclsSchedule,
} from "./refresh-acls.js";

const {
  getSourceMock,
  listBatchMock,
  refreshMock,
  listEnforcingMock,
  enqueueMock,
} = vi.hoisted(() => ({
  getSourceMock: vi.fn(),
  listBatchMock: vi.fn(),
  refreshMock: vi.fn(),
  listEnforcingMock: vi.fn(),
  enqueueMock: vi.fn(),
}));

vi.mock("@rag/db", () => ({
  getSource: getSourceMock,
  listAclRefreshBatch: listBatchMock,
  refreshDocumentAcl: refreshMock,
  listPermissionEnforcingSourceIds: listEnforcingMock,
}));
vi.mock("@rag/ingestion", () => ({ enqueueAclRefresh: enqueueMock }));

const SOURCE_ID = "0b6f2f4e-8a1c-4c3e-9d2a-1f0e9c8b7a60";
const USER = "user:11111111-1111-1111-1111-111111111111";

function enforcingSource(enforcePermissions = true) {
  return {
    id: SOURCE_ID,
    kind: "sharepoint",
    config: { siteId: "s", enforcePermissions },
    labelSource: "declared",
  };
}

/** `n` document rows; ids are zero-padded so they sort like uuids would. */
function docs(n: number, start = 0) {
  return Array.from({ length: n }, (_, i) => ({
    id: `doc-${String(start + i).padStart(6, "0")}`,
    externalId: `d1:item-${start + i}`,
    aclRevision: 7,
  }));
}

function makeConnector(read: (externalId: string) => Promise<AclReading>) {
  return {
    readAcl: vi.fn(read),
    list: vi.fn(),
    fetch: vi.fn(),
    validate: vi.fn(),
  };
}

function deps(connector: unknown = makeConnector(resolvedRead)) {
  const logger = {
    child: vi.fn(() => logger),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  const makeConnectorFn = vi.fn(() => {
    if (connector instanceof Error) throw connector;
    return connector;
  });
  return {
    d: {
      db: { tag: "db" },
      queue: { tag: "queue" },
      logger,
      makeConnector: makeConnectorFn,
    } as unknown as WorkerDeps,
    logger,
    makeConnectorFn,
  };
}

async function resolvedRead(): Promise<AclReading> {
  return { kind: "resolved", principals: [USER] };
}

const job = (data: unknown) => ({ id: "job-1", data }) as never;

function summaries(logger: { info: ReturnType<typeof vi.fn> }) {
  return logger.info.mock.calls
    .map(([fields]) => fields as Record<string, unknown>)
    .filter((f) => f.marker === "acl.refresh.summary");
}

beforeEach(() => {
  vi.clearAllMocks();
  getSourceMock.mockResolvedValue(enforcingSource());
  refreshMock.mockResolvedValue("written");
});

describe("handleRefreshAcls", () => {
  it("pages through document-mode documents 200 at a time", async () => {
    expect(ACL_REFRESH_PAGE_SIZE).toBe(200);
    const page1 = docs(200);
    const page2 = docs(200, 200);
    const page3 = docs(17, 400);
    listBatchMock
      .mockResolvedValueOnce(page1)
      .mockResolvedValueOnce(page2)
      .mockResolvedValueOnce(page3);
    const { d } = deps();

    await handleRefreshAcls(job({ sourceId: SOURCE_ID }), d);

    expect(listBatchMock.mock.calls).toEqual([
      [d.db, SOURCE_ID, null, 200],
      [d.db, SOURCE_ID, page1.at(-1)!.id, 200],
      [d.db, SOURCE_ID, page2.at(-1)!.id, 200],
    ]);
    expect(refreshMock).toHaveBeenCalledTimes(417);
    expect(refreshMock).toHaveBeenCalledWith(
      d.db,
      SOURCE_ID,
      page3[16]!.id,
      { kind: "resolved", principals: [USER] },
      7,
    );
  });

  it("does not count a stale write (a newer sync won) as refreshed", async () => {
    listBatchMock.mockResolvedValueOnce(docs(2));
    refreshMock.mockResolvedValueOnce("stale").mockResolvedValueOnce("written");
    const { d, logger } = deps();

    await handleRefreshAcls(job({ sourceId: SOURCE_ID }), d);

    const summary = JSON.stringify(logger.info.mock.calls);
    expect(summary).toContain('"documents":1');
    expect(summary).toContain('"stale":1');
  });

  it("writes unreadable on a Graph failure", async () => {
    // Fails closed: the document is hidden (zero entries) until the next
    // refresh, never left with its previous grant.
    listBatchMock.mockResolvedValueOnce(docs(3));
    const connector = makeConnector(async (externalId) => {
      if (externalId.endsWith("-0")) {
        return { kind: "unreadable", reason: "error" };
      }
      if (externalId.endsWith("-1")) throw new Error("socket hang up");
      return { kind: "resolved", principals: [USER] };
    });
    const { d, logger } = deps(connector);

    await handleRefreshAcls(job({ sourceId: SOURCE_ID }), d);

    const written = refreshMock.mock.calls.map(([, , id, reading]) => [
      id,
      reading,
    ]);
    expect(written).toEqual([
      ["doc-000000", { kind: "unreadable", reason: "error" }],
      ["doc-000001", { kind: "unreadable", reason: "readFailed" }],
      ["doc-000002", { kind: "resolved", principals: [USER] }],
    ]);
    // Permissions only: content is never downloaded.
    expect(connector.list).not.toHaveBeenCalled();
    expect(connector.fetch).not.toHaveBeenCalled();
    expect(summaries(logger)[0]).toMatchObject({
      resolved: 1,
      unreadable: 2,
      unreadableReasons: { error: 1, readFailed: 1 },
    });
  });

  it("hides every document when the connector cannot be built", async () => {
    listBatchMock.mockResolvedValueOnce(docs(2));
    const { d, logger } = deps(new Error("MS_TENANT_ID missing"));

    await handleRefreshAcls(job({ sourceId: SOURCE_ID }), d);

    expect(refreshMock.mock.calls.map(([, , , reading]) => reading)).toEqual([
      { kind: "unreadable", reason: "connectorUnavailable" },
      { kind: "unreadable", reason: "connectorUnavailable" },
    ]);
    expect(summaries(logger)[0]).toMatchObject({
      unreadable: 2,
      unreadableReasons: { connectorUnavailable: 2 },
    });
  });

  it("hides every document when the connector has no readAcl", async () => {
    listBatchMock.mockResolvedValueOnce(docs(1));
    const { d } = deps({ list: vi.fn(), fetch: vi.fn() });

    await handleRefreshAcls(job({ sourceId: SOURCE_ID }), d);

    expect(refreshMock.mock.calls[0]?.[3]).toEqual({
      kind: "unreadable",
      reason: "aclNotSupported",
    });
  });

  it("counts a reading with a malformed principal as unreadable (the store writes zero entries)", async () => {
    listBatchMock.mockResolvedValueOnce(docs(1));
    const { d, logger } = deps(
      makeConnector(async () => ({
        kind: "resolved",
        principals: ["user:someone@contoso.com"],
      })),
    );

    await handleRefreshAcls(job({ sourceId: SOURCE_ID }), d);

    expect(summaries(logger)[0]).toMatchObject({
      resolved: 0,
      unreadable: 1,
      unreadableReasons: { malformedPrincipal: 1 },
    });
  });

  it("skips a source whose enforcement was turned off mid-run", async () => {
    getSourceMock
      .mockResolvedValueOnce(enforcingSource())
      .mockResolvedValueOnce(enforcingSource(false));
    listBatchMock.mockResolvedValue(docs(200));
    const { d, logger } = deps();

    await handleRefreshAcls(job({ sourceId: SOURCE_ID }), d);

    // The first page ran; the re-check before the second page stopped it.
    expect(listBatchMock).toHaveBeenCalledTimes(1);
    expect(refreshMock).toHaveBeenCalledTimes(200);
    expect(summaries(logger)[0]).toMatchObject({
      outcome: "enforcementTurnedOff",
      documents: 200,
    });
  });

  it("stops at the first write the store refuses because enforcement went off", async () => {
    listBatchMock.mockResolvedValue(docs(200));
    refreshMock
      .mockResolvedValueOnce("written")
      .mockResolvedValue("notEnforcing");
    const connector = makeConnector(resolvedRead);
    const { d, logger } = deps(connector);

    await handleRefreshAcls(job({ sourceId: SOURCE_ID }), d);

    expect(listBatchMock).toHaveBeenCalledTimes(1);
    // At most the in-flight reads finish; the rest of the page is skipped.
    expect(connector.readAcl.mock.calls.length).toBeLessThan(10);
    expect(summaries(logger)[0]).toMatchObject({
      outcome: "enforcementTurnedOff",
      resolved: 1,
    });
  });

  it("does nothing for a source that is missing or not enforcing", async () => {
    getSourceMock.mockResolvedValueOnce(undefined);
    const first = deps();
    await handleRefreshAcls(job({ sourceId: SOURCE_ID }), first.d);
    expect(summaries(first.logger)[0]).toMatchObject({
      outcome: "sourceMissing",
    });

    getSourceMock.mockResolvedValueOnce(enforcingSource(false));
    const second = deps();
    await handleRefreshAcls(job({ sourceId: SOURCE_ID }), second.d);
    expect(summaries(second.logger)[0]).toMatchObject({
      outcome: "notEnforcing",
    });

    expect(listBatchMock).not.toHaveBeenCalled();
    expect(refreshMock).not.toHaveBeenCalled();
    expect(first.makeConnectorFn).not.toHaveBeenCalled();
  });

  it("refuses a payload without a uuid sourceId", async () => {
    const { d, logger } = deps();
    await handleRefreshAcls(job({ sourceId: "../etc" }), d);
    await handleRefreshAcls(job(null), d);
    expect(getSourceMock).not.toHaveBeenCalled();
    expect(summaries(logger).map((s) => s.outcome)).toEqual([
      "invalidPayload",
      "invalidPayload",
    ]);
  });

  it("logs one summary line with counts (marker acl.refresh.summary)", async () => {
    listBatchMock.mockResolvedValueOnce(docs(4));
    refreshMock
      .mockResolvedValueOnce("written")
      .mockResolvedValueOnce("written")
      .mockResolvedValueOnce("documentGone")
      .mockResolvedValueOnce("written");
    const connector = makeConnector(async (externalId) =>
      externalId.endsWith("-1")
        ? { kind: "unreadable", reason: "siteUrlUnavailable" }
        : { kind: "resolved", principals: [USER] },
    );
    const { d, logger } = deps(connector);

    await handleRefreshAcls(job({ sourceId: SOURCE_ID }), d);

    const lines = summaries(logger);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toEqual({
      marker: "acl.refresh.summary",
      sourceId: SOURCE_ID,
      outcome: "completed",
      pages: 1,
      documents: 4,
      resolved: 2,
      unreadable: 1,
      unreadableReasons: { siteUrlUnavailable: 1 },
      documentGone: 1,
      stale: 0,
      durationMs: expect.any(Number),
    });
    // Counts and reason codes only: no principals, external ids or doc ids.
    const logged = JSON.stringify(logger.info.mock.calls);
    expect(logged).not.toContain(USER);
    expect(logged).not.toContain("item-");
    expect(logged).not.toContain("doc-0");
  });

  it("still logs its summary, then throws, when the database fails mid-run", async () => {
    listBatchMock.mockRejectedValueOnce(new Error("db down"));
    const { d, logger } = deps();
    await expect(
      handleRefreshAcls(job({ sourceId: SOURCE_ID }), d),
    ).rejects.toThrow("db down");
    expect(summaries(logger)[0]).toMatchObject({ outcome: "failed" });
  });

  it("buckets a reason that is not a short code as other", async () => {
    listBatchMock.mockResolvedValueOnce(docs(1));
    const { d, logger } = deps(
      makeConnector(async () => ({
        kind: "unreadable",
        reason: "failed for https://contoso.sharepoint.com/sites/x",
      })),
    );
    await handleRefreshAcls(job({ sourceId: SOURCE_ID }), d);
    expect(summaries(logger)[0]?.unreadableReasons).toEqual({ other: 1 });
  });
});

describe("handleRefreshAclsSchedule", () => {
  it("enqueues one refresh per enforcing source", async () => {
    const other = "1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
    listEnforcingMock.mockResolvedValue([SOURCE_ID, other]);
    enqueueMock.mockResolvedValueOnce("job-a").mockResolvedValueOnce(null);
    const { d, logger } = deps();

    await handleRefreshAclsSchedule(job(null), d);

    expect(enqueueMock.mock.calls).toEqual([
      [d.queue, { sourceId: SOURCE_ID }],
      [d.queue, { sourceId: other }],
    ]);
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        marker: "acl.refresh.scheduled",
        sources: 2,
        enqueued: 1,
        alreadyQueued: 1,
      }),
      expect.any(String),
    );
  });

  it("propagates a failure so pg-boss retries the tick", async () => {
    listEnforcingMock.mockRejectedValue(new Error("db down"));
    const { d } = deps();
    await expect(handleRefreshAclsSchedule(job(null), d)).rejects.toThrow(
      "db down",
    );
  });
});
