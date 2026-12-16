import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FileLabelReading } from "@rag/core";
import { runIngestion, type PipelineDeps } from "./pipeline.js";
import {
  DEFAULT_POLICY,
  INTERNAL,
  makeConnector,
  makeDeps,
  OPEN,
  OPTS,
  RESTRICTED,
  SECRET,
  testLabelGate,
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

/**
 * The label gate as the pipeline enforces it: what gets parsed, written and
 * audited for each refusal path. The pure decision table is pinned in
 * classify-document.test.ts and label-gate.test.ts.
 */

function oneDoc(fileLabel?: FileLabelReading) {
  const { connector } = makeConnector([
    { documents: ["d1"], nextCursor: null, done: true },
  ]);
  if (fileLabel) {
    const list = connector.list.bind(connector);
    connector.list = (async (opts: never) => {
      const page = await list(opts);
      return {
        ...page,
        documents: page.documents.map((d) => ({ ...d, fileLabel })),
      };
    }) as typeof connector.list;
  }
  return connector;
}

function blockedRow() {
  return logIngestEventMock.mock.calls
    .map((c) => c[1])
    .find((r) => r.action === "blocked");
}

describe("pipeline label gate — admission", () => {
  it("indexes a document whose declared label is allowed, recording the label everywhere", async () => {
    const deps = makeDeps();
    const result = await runIngestion("src", oneDoc(), null, OPTS, deps);
    expect(result).toMatchObject({ documentsProcessed: 1, chunksCreated: 1 });
    expect(upsertDocumentMock).toHaveBeenCalledWith(
      deps.db,
      expect.objectContaining({ labelId: OPEN.id, gateLabelIds: [OPEN.id] }),
      expect.anything(),
    );
    // The label lives in columns, not in the stored metadata any more.
    expect(upsertDocumentMock.mock.calls[0]![1].metadata).not.toHaveProperty(
      "docClass",
    );
    expect(logIngestEventMock).toHaveBeenCalledWith(
      deps.db,
      expect.objectContaining({
        action: "ingested",
        label: "Open",
        labelId: OPEN.id,
      }),
    );
  });

  it("stores the escalated label and every gate label when the policy allows the escalation", async () => {
    const deps: PipelineDeps = {
      ...makeDeps(),
      labelGate: testLabelGate({
        ...DEFAULT_POLICY,
        allowedLabelIds: [OPEN.id, SECRET.id],
      }),
    };
    (deps.parser.parse as ReturnType<typeof vi.fn>).mockResolvedValue({
      title: "t",
      markdown: "SSN 123-45-6789",
      tables: [],
      metadata: {},
    });
    await runIngestion("src", oneDoc(), null, OPTS, deps);
    expect(upsertDocumentMock).toHaveBeenCalledWith(
      deps.db,
      expect.objectContaining({
        labelId: SECRET.id,
        gateLabelIds: [OPEN.id, SECRET.id],
      }),
      expect.anything(),
    );
  });
});

describe("pipeline label gate — refusals are policy quarantines with an audit row", () => {
  const cases: [string, Partial<PipelineDeps>, string][] = [
    [
      "a source with no declared label",
      { sourceLabel: { labelSource: "declared", declaredLabelId: null } },
      "no-label",
    ],
    ["no policy at all", { labelGate: testLabelGate(null) }, "no-policy"],
    [
      "an empty allow-list",
      {
        labelGate: testLabelGate({ ...DEFAULT_POLICY, allowedLabelIds: [] }),
      },
      "not-allowed",
    ],
    [
      "a declared label the policy does not allow",
      {
        sourceLabel: {
          labelSource: "declared",
          declaredLabelId: RESTRICTED.id,
        },
      },
      "not-allowed",
    ],
    [
      "a never-allow label the stored policy allows",
      { labelGate: testLabelGate(DEFAULT_POLICY, { neverAllow: ["OPEN"] }) },
      "never-allow",
    ],
    [
      "a declared label missing from the catalogue",
      {
        sourceLabel: {
          labelSource: "declared",
          declaredLabelId: "00000000-0000-4000-8000-0000000000ff",
        },
      },
      "unknown-label",
    ],
  ];

  it.each(cases)("%s", async (_name, overrides, refusal) => {
    const deps = { ...makeDeps(), ...overrides } as PipelineDeps;
    const result = await runIngestion("src", oneDoc(), null, OPTS, deps);
    expect(result).toMatchObject({
      documentsProcessed: 1,
      documentsFailed: 0,
      documentsQuarantined: 1,
      documentsQuarantinedGateFailure: 0,
      chunksCreated: 0,
    });
    // Refused before parsing: the content never reached the parser.
    expect(deps.parser.parse).not.toHaveBeenCalled();
    expect(upsertDocumentMock).not.toHaveBeenCalled();
    expect(blockedRow()).toMatchObject({
      docId: null,
      externalId: "d1",
      rejectionReason: expect.stringContaining(`(${refusal})`),
    });
    // Any previously indexed copy is removed.
    expect(deleteDocumentByExternalIdMock).toHaveBeenCalled();
  });

  it("a missing sourceLabel (an untyped caller) refuses rather than defaulting", async () => {
    const deps = { ...makeDeps(), sourceLabel: undefined } as never;
    await runIngestion("src", oneDoc(), null, OPTS, deps);
    expect(upsertDocumentMock).not.toHaveBeenCalled();
    expect(blockedRow()?.rejectionReason).toContain("(no-label)");
  });

  it("an identifier hit escalating to a refused label quarantines after parsing", async () => {
    const deps = makeDeps();
    (deps.parser.parse as ReturnType<typeof vi.fn>).mockResolvedValue({
      title: "t",
      markdown: "SSN 123-45-6789",
      tables: [],
      metadata: {},
    });
    await runIngestion("src", oneDoc(), null, OPTS, deps);
    expect(upsertDocumentMock).not.toHaveBeenCalled();
    expect(blockedRow()).toMatchObject({
      label: "Secret",
      labelId: SECRET.id,
      rejectionReason: expect.stringMatching(
        /^label gate refused \(not-allowed\): final label Secret \(source-declared, identifier-found\)/,
      ),
    });
  });
});

describe("pipeline label gate — file labels", () => {
  const externalIds = new Map([["guid-internal", INTERNAL.id]]);
  const fileDeps = (labelSource: "file" | "file-required"): PipelineDeps => ({
    ...makeDeps(),
    sourceLabel: { labelSource, declaredLabelId: OPEN.id },
    labelGate: testLabelGate(DEFAULT_POLICY, { externalIds }),
  });

  it("uses the file's mapped label", async () => {
    const deps = fileDeps("file");
    await runIngestion(
      "src",
      oneDoc({
        status: "labelled",
        externalIds: ["GUID-INTERNAL"],
        protection: false,
      }),
      null,
      OPTS,
      deps,
    );
    expect(upsertDocumentMock).toHaveBeenCalledWith(
      deps.db,
      expect.objectContaining({ labelId: INTERNAL.id }),
      expect.anything(),
    );
  });

  it.each([
    ["no reading at all", undefined, "file-label-unreadable"],
    [
      "an unreadable label",
      { status: "unreadable", reason: "timeout" },
      "file-label-unreadable",
    ],
    [
      "an unknown label id",
      { status: "labelled", externalIds: ["guid-x"], protection: false },
      "file-label-unknown",
    ],
    [
      "a protecting label",
      { status: "labelled", externalIds: ["guid-internal"], protection: true },
      "file-label-protected",
    ],
  ] as [string, FileLabelReading | undefined, string][])(
    "refuses %s without parsing",
    async (_n, reading, refusal) => {
      const deps = fileDeps("file");
      await runIngestion("src", oneDoc(reading), null, OPTS, deps);
      expect(deps.parser.parse).not.toHaveBeenCalled();
      expect(upsertDocumentMock).not.toHaveBeenCalled();
      expect(blockedRow()?.rejectionReason).toContain(`(${refusal})`);
    },
  );

  it("audits the connector's token for an unusable label (e.g. the 423 code), never text", async () => {
    const deps = fileDeps("file");
    await runIngestion(
      "src",
      oneDoc({ status: "protected", reason: "fileDoubleKeyEncrypted" }),
      null,
      OPTS,
      deps,
    );
    expect(blockedRow()?.rejectionReason).toContain(
      "(file-label-protected): final label unlabelled (unlabelled-source) [file label: fileDoubleKeyEncrypted]",
    );
  });

  it("an unlabelled file falls back to the declared label in `file` mode", async () => {
    const deps = fileDeps("file");
    await runIngestion(
      "src",
      oneDoc({ status: "unlabelled" }),
      null,
      OPTS,
      deps,
    );
    expect(upsertDocumentMock).toHaveBeenCalledWith(
      deps.db,
      expect.objectContaining({ labelId: OPEN.id }),
      expect.anything(),
    );
  });

  it("an unlabelled file is refused in `file-required` mode", async () => {
    const deps = fileDeps("file-required");
    await runIngestion(
      "src",
      oneDoc({ status: "unlabelled" }),
      null,
      OPTS,
      deps,
    );
    expect(upsertDocumentMock).not.toHaveBeenCalled();
    expect(blockedRow()?.rejectionReason).toContain("(file-label-missing)");
  });
});

describe("pipeline label gate — the policy is re-checked at write time", () => {
  it("passes the ceiling to the write, so it re-checks the CURRENT policy", async () => {
    const deps: PipelineDeps = {
      ...makeDeps(),
      labelGate: testLabelGate(DEFAULT_POLICY, { neverAllow: ["Restricted"] }),
    };
    await runIngestion("src", oneDoc(), null, OPTS, deps);
    expect(upsertDocumentMock).toHaveBeenCalledWith(
      deps.db,
      expect.objectContaining({ labelId: OPEN.id }),
      { neverAllowLabels: ["restricted"] },
    );
  });

  it("a document the write quarantined (policy tightened mid-ingest) is not chunked and is audited", async () => {
    upsertDocumentMock.mockResolvedValue({
      id: "doc-1",
      contentChanged: true,
      quarantined: true,
    });
    const deps = makeDeps();
    const result = await runIngestion("src", oneDoc(), null, OPTS, deps);
    expect(result).toMatchObject({
      documentsQuarantined: 1,
      documentsQuarantinedGateFailure: 0,
      chunksCreated: 0,
    });
    expect(replaceChunksMock).not.toHaveBeenCalled();
    const actions = logIngestEventMock.mock.calls.map((c) => c[1].action);
    expect(actions).toEqual(["quarantined"]);
    expect(logIngestEventMock.mock.calls[0]![1]).toMatchObject({
      docId: "doc-1",
      label: "Open",
      rejectionReason: expect.stringContaining("write time"),
    });
  });
});
