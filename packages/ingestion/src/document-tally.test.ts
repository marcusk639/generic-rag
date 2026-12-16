import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@rag/db";
import type { Logger } from "pino";

const { logIngestEventMock, invalidateMock } = vi.hoisted(() => ({
  logIngestEventMock: vi.fn(),
  invalidateMock: vi.fn(),
}));

vi.mock("@rag/db", () => ({
  logIngestEvent: logIngestEventMock,
  invalidateDocumentContentHash: invalidateMock,
  listRetryableIngestFailures: vi.fn(),
}));

const { emptyTally, ingestAndTally, recordIngestFailure } =
  await import("./document-tally.js");

const db = {} as Db;
const log = { error: vi.fn(), warn: vi.fn() } as unknown as Logger;
const row = {
  sourceId: "00000000-0000-0000-0000-000000000001",
  externalId: "doc-1",
  label: { name: "Open", id: "00000000-0000-4000-8000-00000000000a" },
};

describe("recordIngestFailure", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    logIngestEventMock.mockResolvedValue(undefined);
    invalidateMock.mockResolvedValue(undefined);
  });

  it("invalidates the stored content hash so the next run re-embeds instead of serving the previous version's chunks", async () => {
    await recordIngestFailure(db, log, row, new Error("503 UNAVAILABLE"));
    expect(invalidateMock).toHaveBeenCalledWith(
      db,
      row.sourceId,
      row.externalId,
    );
    expect(logIngestEventMock).toHaveBeenCalled();
  });

  it("still records the failure when invalidation itself fails", async () => {
    invalidateMock.mockRejectedValue(new Error("db down"));
    await recordIngestFailure(db, log, row, new Error("boom"));
    expect(logIngestEventMock).toHaveBeenCalled();
  });
});

describe("ingestAndTally", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    logIngestEventMock.mockResolvedValue(undefined);
    invalidateMock.mockResolvedValue(undefined);
  });

  const base = { db, log, sourceId: row.sourceId, label: row.label };

  it("folds every outcome kind into the tally it is given", async () => {
    const outcomes = {
      a: { outcome: "indexed", chunksCreated: 4 },
      b: { outcome: "indexed", chunksCreated: 0 },
      c: { outcome: "quarantined", cause: "policy", chunksCreated: 0 },
      d: { outcome: "quarantined", cause: "gate-failure", chunksCreated: 0 },
      e: { outcome: "unchanged", chunksCreated: 0 },
      f: { outcome: "skipped", chunksCreated: 0 },
    } as const;
    const into = { ...emptyTally(), documentsProcessed: 10, chunksCreated: 1 };

    await ingestAndTally({
      ...base,
      items: Object.keys(outcomes).map((externalId) => ({ externalId })),
      concurrency: 2,
      ingest: async ({ externalId }) =>
        outcomes[externalId as keyof typeof outcomes],
      onFailure: vi.fn(),
      into,
    });

    expect(into).toEqual({
      documentsProcessed: 16,
      documentsFailed: 0,
      chunksCreated: 5,
      documentsQuarantined: 2,
      documentsQuarantinedGateFailure: 1,
    });
    expect(logIngestEventMock).not.toHaveBeenCalled();
  });

  it("counts a rejection as failed, calls onFailure with its own id, and records it", async () => {
    const into = emptyTally();
    const onFailure = vi.fn();
    const boom = new Error("boom");

    await ingestAndTally({
      ...base,
      items: [{ externalId: "ok" }, { externalId: "bad" }],
      concurrency: 2,
      ingest: async ({ externalId }) => {
        if (externalId === "bad") throw boom;
        return { outcome: "indexed", chunksCreated: 1 };
      },
      onFailure,
      into,
    });

    expect(into).toMatchObject({ documentsProcessed: 1, documentsFailed: 1 });
    expect(onFailure).toHaveBeenCalledExactlyOnceWith("bad", boom);
    expect(invalidateMock).toHaveBeenCalledWith(db, row.sourceId, "bad");
    expect(logIngestEventMock).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        externalId: "bad",
        action: "failed",
        label: "Open",
        labelId: row.label.id,
      }),
    );
  });

  it("finishes the tally when recording a failure itself fails", async () => {
    logIngestEventMock.mockRejectedValue(new Error("db down"));
    const into = emptyTally();
    await expect(
      ingestAndTally({
        ...base,
        items: [{ externalId: "bad" }, { externalId: "ok" }],
        concurrency: 1,
        ingest: async ({ externalId }) => {
          if (externalId === "bad") throw new Error("boom");
          return { outcome: "indexed", chunksCreated: 2 };
        },
        onFailure: vi.fn(),
        into,
      }),
    ).resolves.toBeUndefined();
    expect(into).toMatchObject({
      documentsProcessed: 1,
      documentsFailed: 1,
      chunksCreated: 2,
    });
  });

  it("never runs more than `concurrency` ingests at once", async () => {
    let inFlight = 0;
    let max = 0;
    await ingestAndTally({
      ...base,
      items: ["a", "b", "c", "d"].map((externalId) => ({ externalId })),
      concurrency: 1,
      ingest: async () => {
        inFlight++;
        max = Math.max(max, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 1));
        inFlight--;
        return { outcome: "indexed", chunksCreated: 0 };
      },
      onFailure: vi.fn(),
      into: emptyTally(),
    });
    expect(max).toBe(1);
  });
});
