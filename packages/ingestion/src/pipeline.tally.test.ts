import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  Connector,
  ConnectorListResult,
  ContentScanner,
  Parser,
  SourceDocument,
} from "@rag/core";
import { runIngestion, type PipelineDeps } from "./pipeline.js";
import { makeDeps, OPTS } from "./pipeline.test-harness.js";

/**
 * The whole run tally, pinned in one place.
 *
 * The page loop and the retry pass each turn an `IngestOutcome` into counts.
 * They were written separately and drifted more than once, so this pins every
 * field of `PipelineRunResult` over one run that hits every outcome on both
 * paths.
 *
 * Outcomes are chosen by the document's id, which the harness parser puts in
 * the title and markdown the scanner reads:
 *   "flag"  → the scanner flags it        → policy quarantine
 *   "gate"  → the scanner throws          → gate-failure quarantine
 *   "fails" → the parser throws           → failed
 *   "skip"  → an excluded metadata.path   → skipped
 *   "same"  → the stored hash matches     → unchanged
 */
const {
  updateSourceCursorMock,
  upsertDocumentMock,
  replaceChunksMock,
  documentHasChunksForModelMock,
  documentHasStorageMock,
  logIngestEventMock,
  invalidateHashMock,
  listRetryableIngestFailuresMock,
} = vi.hoisted(() => ({
  updateSourceCursorMock: vi.fn(),
  upsertDocumentMock: vi.fn(),
  replaceChunksMock: vi.fn(),
  documentHasChunksForModelMock: vi.fn(),
  documentHasStorageMock: vi.fn(),
  logIngestEventMock: vi.fn(),
  invalidateHashMock: vi.fn(),
  listRetryableIngestFailuresMock: vi.fn(),
}));

vi.mock("@rag/db", () => ({
  updateSourceCursor: updateSourceCursorMock,
  upsertDocument: upsertDocumentMock,
  replaceChunks: replaceChunksMock,
  documentHasChunksForModel: documentHasChunksForModelMock,
  documentHasStorage: documentHasStorageMock,
  deleteDocumentByExternalId: vi
    .fn()
    .mockResolvedValue({ deleted: false, storageKey: null }),
  setDocumentStorage: vi.fn(),
  logIngestEvent: logIngestEventMock,
  clearDocumentStorage: vi.fn().mockResolvedValue({ storageKey: null }),
  invalidateDocumentContentHash: invalidateHashMock,
  listRetryableIngestFailures: listRetryableIngestFailuresMock,
}));

const SWITCHING_SCANNER: ContentScanner = {
  name: "fake-switching",
  scan: async (text: string) => {
    if (text.includes("gate")) throw new Error("model unreachable");
    if (text.includes("flag"))
      return { flagged: true, findings: ["client name"] };
    return { flagged: false, findings: [] };
  },
};

function sourceDoc(externalId: string): SourceDocument {
  return {
    externalId,
    title: externalId,
    modifiedAt: new Date().toISOString(),
    mimeType: "text/plain",
    content: Buffer.from(`content-${externalId}`),
    metadata: externalId.includes("skip")
      ? { path: "/Clients/Personnel Files/x.docx" }
      : { path: "/shared/handbook" },
  };
}

/**
 * One page of `pageIds`; `fetch` serves any id except one containing
 * "nofetch". Only the retry pass calls `fetch`, so `maxInFlightFetches` is the
 * retry pass's real concurrency.
 */
let inFlightFetches = 0;
let maxInFlightFetches = 0;
function connectorFor(pageIds: string[]): Connector {
  return {
    kind: "custom",
    validate: vi.fn(),
    fetch: vi.fn(async (externalId: string) => {
      inFlightFetches++;
      maxInFlightFetches = Math.max(maxInFlightFetches, inFlightFetches);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlightFetches--;
      if (externalId.includes("nofetch")) throw new Error("404");
      return sourceDoc(externalId);
    }),
    list: vi.fn(async (): Promise<ConnectorListResult> => ({
      documents: pageIds.map(sourceDoc),
      nextCursor: "c1",
      done: true,
    })),
  } as unknown as Connector;
}

function recordingLogger() {
  const lines: {
    level: string;
    marker: unknown;
    msg: unknown;
    obj: Record<string, unknown>;
  }[] = [];
  const at = (level: string) => (obj: unknown, msg?: unknown) => {
    const fields = (obj ?? {}) as Record<string, unknown>;
    lines.push({ level, marker: fields.marker, msg, obj: fields });
  };
  const logger = {
    info: at("info"),
    warn: at("warn"),
    error: at("error"),
    debug: at("debug"),
    child: () => logger,
  };
  return { logger, lines };
}

function depsWith(logger: unknown, overrides: Partial<PipelineDeps> = {}) {
  const base = makeDeps();
  const parse = base.parser.parse;
  const parser = {
    parse: vi.fn(async (input: { filename: string }) => {
      if (String(input.filename).includes("fails"))
        throw new Error("ParserError");
      return (parse as (i: unknown) => unknown)(input);
    }),
  } as unknown as Parser;
  // Distinct chunk counts, so `chunksCreated` is a sum and not a count of
  // indexed documents.
  const chunker = {
    chunk: vi.fn(async (parsed: { title: string }) => {
      const n = parsed.title.includes("r-ok")
        ? 3
        : parsed.title.includes("p-ok")
          ? 2
          : 1;
      return Array.from({ length: n }, (_, ordinal) => ({
        hash: `h${ordinal}`,
        text: `t${ordinal}`,
        tokenCount: 1,
        ordinal,
        headingPath: [],
      }));
    }),
  } as unknown as PipelineDeps["chunker"];
  return {
    ...base,
    parser,
    chunker,
    logger,
    scanner: SWITCHING_SCANNER,
    ...overrides,
  } as PipelineDeps;
}

function ingestLogRows(action: string): string[] {
  return logIngestEventMock.mock.calls
    .map((call) => call[1] as { action: string; externalId: string })
    .filter((row) => row.action === action)
    .map((row) => row.externalId)
    .sort();
}

const RETRY_IDS = ["r-ok", "r-flag", "r-gate", "r-nofetch", "r-fails"];
const PAGE_IDS = ["p-ok", "p-flag", "p-gate", "p-fails", "p-skip", "p-same"];

beforeEach(() => {
  vi.clearAllMocks();
  upsertDocumentMock.mockImplementation(
    async (_db: unknown, row: { externalId: string }) => ({
      id: `id-${row.externalId}`,
      contentChanged: !row.externalId.includes("same"),
    }),
  );
  replaceChunksMock.mockResolvedValue(undefined);
  updateSourceCursorMock.mockResolvedValue(undefined);
  documentHasChunksForModelMock.mockResolvedValue(true);
  documentHasStorageMock.mockResolvedValue(true);
  logIngestEventMock.mockResolvedValue(undefined);
  invalidateHashMock.mockResolvedValue(undefined);
  listRetryableIngestFailuresMock.mockResolvedValue(RETRY_IDS);
  inFlightFetches = 0;
  maxInFlightFetches = 0;
});

function logged(
  lines: ReturnType<typeof recordingLogger>["lines"],
  marker: string,
) {
  return lines.filter((l) => l.marker === marker).map((l) => l.obj);
}

describe("runIngestion tally — every outcome on both paths", () => {
  it("pins every field of the run result", async () => {
    const { logger, lines } = recordingLogger();

    const result = await runIngestion(
      "src",
      connectorFor(PAGE_IDS),
      null,
      { ...OPTS, retryFailed: true },
      depsWith(logger),
    );

    expect(result).toEqual({
      // retry: ok, flag, gate · page: ok, flag, gate, skip, same
      documentsProcessed: 8,
      // retry: nofetch, fails · page: fails
      documentsFailed: 3,
      // r-ok's 3 + p-ok's 2. The retry pass used to drop its chunks.
      chunksCreated: 5,
      documentsDeleted: 0,
      documentsSkippedOversize: 0,
      documentsQuarantined: 4,
      documentsQuarantinedGateFailure: 2,
      // retry: ok, flag, gate — every retry that did not throw
      documentsRetried: 3,
      done: true,
      nextCursor: "c1",
    });

    // The retry pass runs one document at a time (U9 D5), whatever
    // `opts.concurrency` is.
    expect(OPTS.concurrency).toBeGreaterThan(1);
    expect(maxInFlightFetches).toBe(1);

    expect(logged(lines, "ingest.run.summary")).toEqual([
      {
        marker: "ingest.run.summary",
        documentsProcessed: 8,
        documentsFailed: 3,
        documentsDeleted: 0,
        documentsSkippedOversize: 0,
        documentsQuarantined: 4,
        documentsQuarantinedGateFailure: 2,
        chunksCreated: 5,
        done: true,
        pagesProcessed: 1,
      },
    ]);
    expect(logged(lines, "ingest.retry_pass")).toEqual([
      {
        marker: "ingest.retry_pass",
        attempted: 5,
        documentsProcessed: 3,
        documentsFailed: 2,
        chunksCreated: 3,
        documentsQuarantined: 2,
        documentsQuarantinedGateFailure: 1,
      },
    ]);

    expect(ingestLogRows("failed")).toEqual([
      "p-fails",
      "r-fails",
      "r-nofetch",
    ]);
    expect(
      lines.filter(
        (l) => l.level === "warn" && l.marker === "ingest.retry_failed",
      ),
    ).toHaveLength(2);
    expect(
      lines.filter((l) => l.level === "error" && l.msg === "document failed"),
    ).toHaveLength(1);
    expect(
      lines.filter(
        (l) =>
          l.level === "error" && l.marker === "ingest.gate_failure_quarantine",
      ),
    ).toHaveLength(1);
  });

  it("counts chunks a retry indexes, and does not call a run that indexed only retries all-quarantined", async () => {
    // The retry pass called the same ingestOne but dropped `chunksCreated`, so
    // ingestion_jobs.chunks_created under-reported and a run whose only
    // indexing came from retries looked like nothing was indexed.
    listRetryableIngestFailuresMock.mockResolvedValue(["r-ok"]);
    const { logger, lines } = recordingLogger();

    const result = await runIngestion(
      "src",
      connectorFor(["p-flag"]),
      null,
      { ...OPTS, retryFailed: true },
      depsWith(logger),
    );

    expect(result.chunksCreated).toBe(3);
    expect(result.documentsQuarantined).toBe(1);
    expect(logged(lines, "ingest.all_quarantined")).toEqual([]);
  });

  it("counts every document of a source with no usable label as a POLICY quarantine on both paths, never a failure", async () => {
    listRetryableIngestFailuresMock.mockResolvedValue(["r-ok"]);
    const { logger } = recordingLogger();

    const result = await runIngestion(
      "src",
      connectorFor(["p-ok"]),
      null,
      { ...OPTS, retryFailed: true },
      depsWith(logger, {
        sourceLabel: { labelSource: "declared", declaredLabelId: null },
      }),
    );

    expect(result).toMatchObject({
      documentsProcessed: 2,
      documentsFailed: 0,
      chunksCreated: 0,
      documentsQuarantined: 2,
      documentsQuarantinedGateFailure: 0,
      documentsRetried: 1,
    });
    expect(ingestLogRows("blocked")).toEqual(["p-ok", "r-ok"]);
    expect(ingestLogRows("failed")).toEqual([]);
  });
});
