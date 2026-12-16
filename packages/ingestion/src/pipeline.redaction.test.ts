import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LoadedPack } from "@rag/core";
import { runIngestion, type PipelineDeps } from "./pipeline.js";
import {
  makeConnector,
  makeDeps,
  makeObjectStore,
  OPTS,
} from "./pipeline.test-harness.js";

// Mock the @rag/db sinks so the pipeline's control flow (page loop, cursor
// persistence, done reporting) can be tested without a live Postgres.
const {
  updateSourceCursorMock,
  upsertDocumentMock,
  replaceChunksMock,
  documentHasChunksMock,
  documentHasStorageMock,
  deleteDocumentByExternalIdMock,
  setDocumentStorageMock,
  logIngestEventMock,
  clearDocumentStorageMock,
  listRetryableIngestFailuresMock,
} = vi.hoisted(() => ({
  updateSourceCursorMock: vi.fn(),
  upsertDocumentMock: vi.fn(),
  replaceChunksMock: vi.fn(),
  documentHasChunksMock: vi.fn(),
  documentHasStorageMock: vi.fn(),
  deleteDocumentByExternalIdMock: vi.fn(),
  setDocumentStorageMock: vi.fn(),
  logIngestEventMock: vi.fn(),
  clearDocumentStorageMock: vi.fn(),
  listRetryableIngestFailuresMock: vi.fn(),
}));

vi.mock("@rag/db", () => ({
  updateSourceCursor: updateSourceCursorMock,
  upsertDocument: upsertDocumentMock,
  replaceChunks: replaceChunksMock,
  documentHasChunks: documentHasChunksMock,
  documentHasStorage: documentHasStorageMock,
  deleteDocumentByExternalId: deleteDocumentByExternalIdMock,
  setDocumentStorage: setDocumentStorageMock,
  logIngestEvent: logIngestEventMock,
  clearDocumentStorage: clearDocumentStorageMock,
  invalidateDocumentContentHash: vi.fn().mockResolvedValue(undefined),
  listRetryableIngestFailures: listRetryableIngestFailuresMock,
}));

beforeEach(() => {
  vi.clearAllMocks();
  upsertDocumentMock.mockResolvedValue({ id: "doc-1", contentChanged: true });
  replaceChunksMock.mockResolvedValue(undefined);
  updateSourceCursorMock.mockResolvedValue(undefined);
  documentHasChunksMock.mockResolvedValue(true);
  documentHasStorageMock.mockResolvedValue(true);
  deleteDocumentByExternalIdMock.mockResolvedValue({
    deleted: true,
    storageKey: null,
  });
  setDocumentStorageMock.mockResolvedValue(undefined);
  logIngestEventMock.mockResolvedValue(undefined);
  clearDocumentStorageMock.mockResolvedValue({ storageKey: null });
  listRetryableIngestFailuresMock.mockResolvedValue([]);
});

describe("redaction covers tables and title, not only markdown", () => {
  // `account` is masked but is NOT an identifier hit, so the document is
  // indexed — the case where unredacted table cells would reach the chunks.
  const ACCOUNT_PACK: LoadedPack = {
    id: "acct",
    version: "1.0.0",
    scanners: [
      {
        id: "account",
        kind: "identifying",
        disposition: "redact",
        re: /\bACCT-\d{6}\b/g,
        contextWindow: 60,
      },
    ],
  };

  it("hands the chunker redacted table cells and stores a redacted title", async () => {
    const deps = { ...makeDeps(), pack: ACCOUNT_PACK };
    const md = "| Client | Account |\n| --- | --- |\n| A | ACCT-123456 |";
    (deps.parser.parse as ReturnType<typeof vi.fn>).mockResolvedValue({
      title: "Ledger ACCT-999999",
      markdown: md,
      tables: [
        {
          markdown: md,
          sheetName: "Sheet1",
          sheetType: "tabular",
          headers: ["Client", "Account"],
          rows: [["A", "ACCT-123456"]],
          rowCount: 1,
          columnCount: 2,
        },
      ],
      metadata: {},
    });
    const { connector } = makeConnector([
      { documents: ["ledger"], nextCursor: null, done: true },
    ]);

    await runIngestion("src", connector, null, OPTS, deps);

    const chunkerInput = (deps.chunker.chunk as ReturnType<typeof vi.fn>).mock
      .calls[0]?.[0];
    expect(JSON.stringify(chunkerInput)).not.toMatch(/ACCT-\d{6}/);
    expect(upsertDocumentMock).toHaveBeenCalledWith(
      deps.db,
      expect.objectContaining({ title: "Ledger [REDACTED-ACCT]" }),
      expect.anything(),
    );
  });
});

describe("a redacted document never keeps a downloadable original", () => {
  const ACCOUNT_PACK: LoadedPack = {
    id: "acct",
    version: "1.0.0",
    scanners: [
      {
        id: "account",
        kind: "identifying",
        disposition: "redact",
        re: /\bACCT-\d{6}\b/g,
        contextWindow: 60,
      },
    ],
  };

  function redactingDeps() {
    const objectStore = makeObjectStore();
    const deps = {
      ...makeDeps(),
      pack: ACCOUNT_PACK,
      objectStore,
    } as PipelineDeps;
    (deps.parser.parse as ReturnType<typeof vi.fn>).mockResolvedValue({
      title: "Ledger",
      markdown: "Account ACCT-123456 notes",
      tables: [],
      metadata: {},
    });
    return { deps, objectStore };
  }

  it("does not upload the raw bytes and records the redaction count in metadata", async () => {
    const { deps, objectStore } = redactingDeps();
    const { connector } = makeConnector([
      { documents: ["ledger"], nextCursor: null, done: true },
    ]);

    await runIngestion("src", connector, null, OPTS, deps);

    expect(objectStore.put).not.toHaveBeenCalled();
    expect(setDocumentStorageMock).not.toHaveBeenCalled();
    expect(upsertDocumentMock).toHaveBeenCalledWith(
      deps.db,
      expect.objectContaining({
        metadata: expect.objectContaining({ redactedIdentifierCount: 1 }),
      }),
      expect.anything(),
    );
  });

  it("removes an original stored by an earlier, pre-redaction run", async () => {
    clearDocumentStorageMock.mockResolvedValue({
      storageKey: "sources/src/ledger",
    });
    const { deps, objectStore } = redactingDeps();
    const { connector } = makeConnector([
      { documents: ["ledger"], nextCursor: null, done: true },
    ]);

    await runIngestion("src", connector, null, OPTS, deps);

    expect(clearDocumentStorageMock).toHaveBeenCalledWith(deps.db, "doc-1");
    expect(objectStore.delete).toHaveBeenCalledWith("sources/src/ledger");
  });
});

describe("sensitive-data scanning at ingest", () => {
  it("BLOCKS a document containing an SSN rather than ingesting and flagging it", async () => {
    // ⚠ Behaviour changed 2026-08-03 (Layer 3). This test previously asserted
    // that SSN-bearing content was INGESTED and then flagged for review. That
    // is exactly what allowed 858 documents — including a spreadsheet with 522
    // SSN-shaped values — to be chunked, embedded, and sent to a third-party
    // API. Flagging after the fact does not undo a disclosure.
    //
    // The document is now quarantined before any of that, AND a durable audit
    // event is written: preventing the disclosure without recording that the
    // pipeline saw sensitive content would destroy the compliance evidence.
    const deps = makeDeps();
    (deps.parser.parse as ReturnType<typeof vi.fn>).mockResolvedValue({
      title: "client-return",
      markdown: "Client SSN: 123-45-6789. Total income: $150,000.",
      tables: [],
      metadata: {},
    });
    const { connector } = makeConnector([
      { documents: ["tax-return"], nextCursor: null, done: true },
    ]);
    const result = await runIngestion("src-id", connector, null, OPTS, deps);

    // Nothing was indexed.
    expect(result.chunksCreated).toBe(0);
    expect(logIngestEventMock).not.toHaveBeenCalledWith(
      deps.db,
      expect.objectContaining({ action: "ingested" }),
    );

    // But the event is recorded, escalated to the identifier label.
    expect(logIngestEventMock).toHaveBeenCalledWith(
      deps.db,
      expect.objectContaining({
        sourceId: "src-id",
        action: "blocked",
        label: "Secret",
        rejectionReason: expect.stringContaining("identifier-found"),
      }),
    );
  });

  it("does NOT log tri-flagged for clean documents", async () => {
    // makeDeps returns "# filename\n\nbody" — no sensitive-data patterns.
    const deps = makeDeps();
    const { connector } = makeConnector([
      { documents: ["clean-doc"], nextCursor: null, done: true },
    ]);
    await runIngestion("src-id", connector, null, OPTS, deps);

    // Only the "ingested" event — no tri-flagged.
    expect(logIngestEventMock).toHaveBeenCalledOnce();
    expect(logIngestEventMock).toHaveBeenCalledWith(
      deps.db,
      expect.objectContaining({ action: "ingested" }),
    );
  });

  // A contextual-only match (no identifier, so no quarantine) is flagged only
  // when the deployment opted into the set that defines it. The stored action
  // and reason prefix keep their pre-rename spelling: they are persisted.
  const CONTEXTUAL_ONLY = "Form 1040 line 15 shows $85,000 of income.";

  it("flags a us-tax match when the deployment enables that set", async () => {
    const deps = {
      ...makeDeps(),
      sensitivePatternSets: ["us-identifiers", "us-tax"] as const,
    };
    (deps.parser.parse as ReturnType<typeof vi.fn>).mockResolvedValue({
      title: "procedure",
      markdown: CONTEXTUAL_ONLY,
      tables: [],
      metadata: {},
    });
    const { connector } = makeConnector([
      { documents: ["procedure"], nextCursor: null, done: true },
    ]);
    await runIngestion("src-id", connector, null, OPTS, deps);

    expect(logIngestEventMock).toHaveBeenCalledWith(
      deps.db,
      expect.objectContaining({
        action: "tri-flagged",
        rejectionReason: "TRI patterns: tax-form+amount",
      }),
    );
  });

  it("does not flag the same text under the default pattern sets", async () => {
    const deps = makeDeps();
    (deps.parser.parse as ReturnType<typeof vi.fn>).mockResolvedValue({
      title: "procedure",
      markdown: CONTEXTUAL_ONLY,
      tables: [],
      metadata: {},
    });
    const { connector } = makeConnector([
      { documents: ["procedure"], nextCursor: null, done: true },
    ]);
    await runIngestion("src-id", connector, null, OPTS, deps);

    expect(logIngestEventMock).not.toHaveBeenCalledWith(
      deps.db,
      expect.objectContaining({ action: "tri-flagged" }),
    );
  });
});
