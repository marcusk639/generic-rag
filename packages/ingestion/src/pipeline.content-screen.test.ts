import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ContentScreen, ContentScreenHit } from "@rag/core";
import { runIngestion } from "./pipeline.js";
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
import type { PipelineDeps } from "./pipeline.js";

/**
 * The deterministic content screen at ingest: a hit is Layer 3 evidence
 * (protected term -> term escalation label, missed identifier -> identifier
 * escalation label, screen-failed -> always refused), quarantined as POLICY with the
 * categories in the audit row; a throwing screen is a GATE FAILURE; report
 * mode records a flag and indexes.
 */
const {
  updateSourceCursorMock,
  upsertDocumentMock,
  replaceChunksMock,
  documentHasChunksMock,
  documentHasStorageMock,
  setDocumentStorageMock,
  logIngestEventMock,
  deleteDocumentByExternalIdMock,
  listRetryableIngestFailuresMock,
} = vi.hoisted(() => ({
  updateSourceCursorMock: vi.fn(),
  upsertDocumentMock: vi.fn(),
  replaceChunksMock: vi.fn(),
  documentHasChunksMock: vi.fn(),
  documentHasStorageMock: vi.fn(),
  setDocumentStorageMock: vi.fn(),
  logIngestEventMock: vi.fn(),
  deleteDocumentByExternalIdMock: vi.fn(),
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
  clearDocumentStorage: vi.fn().mockResolvedValue({ storageKey: null }),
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
  setDocumentStorageMock.mockResolvedValue(undefined);
  logIngestEventMock.mockResolvedValue(undefined);
  deleteDocumentByExternalIdMock.mockResolvedValue({
    deleted: false,
    storageKey: null,
  });
  listRetryableIngestFailuresMock.mockResolvedValue([]);
});

function screenReturning(hits: ContentScreenHit[]): ContentScreen & {
  seen: string[];
} {
  const seen: string[] = [];
  return {
    namesEnabled: true,
    seen,
    screen: async (text) => {
      seen.push(text);
      return hits;
    },
  };
}

const NAME_HIT: ContentScreenHit = {
  category: "protected-term",
  locator: "chars:0-5",
};
const SSN_HIT: ContentScreenHit = { category: "ssn", locator: "chars:6-17" };

function onePage() {
  return makeConnector([{ documents: ["doc-a"], nextCursor: "c1", done: true }])
    .connector;
}

function auditRows(): { action: string; rejectionReason?: string }[] {
  return logIngestEventMock.mock.calls.map(
    (call) => call[1] as { action: string; rejectionReason?: string },
  );
}

describe("runIngestion — deterministic content screen", () => {
  it("quarantines a document naming a client as a POLICY quarantine, with categories in the audit row", async () => {
    const deps = {
      ...makeDeps(),
      contentScreen: screenReturning([NAME_HIT]),
    } as PipelineDeps;

    const result = await runIngestion("src", onePage(), null, OPTS, deps);

    expect(result.documentsQuarantined).toBe(1);
    expect(result.documentsQuarantinedGateFailure).toBe(0);
    expect(upsertDocumentMock).not.toHaveBeenCalled();
    const blocked = auditRows().filter((r) => r.action === "blocked");
    expect(blocked).toHaveLength(1);
    expect(blocked[0]!.rejectionReason).toMatch(
      /final label Restricted \(.*protected-term-found/,
    );
    expect(blocked[0]!.rejectionReason).toContain(
      "[content screen: protected-term]",
    );
  });

  it("escalates a missed identifier to the identifier label", async () => {
    const deps = {
      ...makeDeps(),
      contentScreen: screenReturning([SSN_HIT]),
    } as PipelineDeps;
    await runIngestion("src", onePage(), null, OPTS, deps);
    const blocked = auditRows().find((r) => r.action === "blocked");
    expect(blocked?.rejectionReason).toMatch(
      /final label Secret .*screen-identifier-found/,
    );
  });

  it("purges a previously indexed copy when a later sync quarantines it", async () => {
    const deps = {
      ...makeDeps(),
      contentScreen: screenReturning([NAME_HIT]),
    } as PipelineDeps;
    await runIngestion("src", onePage(), null, OPTS, deps);
    expect(deleteDocumentByExternalIdMock).toHaveBeenCalled();
  });

  it("treats a throwing screen as a GATE FAILURE, never indexing the document unscreened", async () => {
    const throwing: ContentScreen = {
      namesEnabled: true,
      screen: async () => {
        throw new Error("boom");
      },
    };
    const deps = { ...makeDeps(), contentScreen: throwing } as PipelineDeps;

    const result = await runIngestion("src", onePage(), null, OPTS, deps);

    expect(result.documentsQuarantinedGateFailure).toBe(1);
    expect(upsertDocumentMock).not.toHaveBeenCalled();
    expect(
      auditRows().find((r) => r.action === "blocked")?.rejectionReason,
    ).toBe("gate-failure: content screen failed");
  });

  it("report mode still quarantines a missed identifier", async () => {
    const deps = {
      ...makeDeps(),
      contentScreen: screenReturning([NAME_HIT, SSN_HIT]),
      contentScreenMode: "report",
    } as PipelineDeps;

    const result = await runIngestion("src", onePage(), null, OPTS, deps);

    expect(result.documentsQuarantined).toBe(1);
    expect(upsertDocumentMock).not.toHaveBeenCalled();
    expect(auditRows().map((r) => r.action)).toEqual([
      "client-screen-flagged",
      "blocked",
    ]);
  });

  it("quarantines on screen-failed (a remote screen with no verdict), even in report mode", async () => {
    const FAILED: ContentScreenHit = {
      category: "screen-failed",
      locator: "provider:http",
    };
    for (const mode of ["enforce", "report"] as const) {
      vi.clearAllMocks();
      const deps = {
        ...makeDeps(),
        contentScreen: screenReturning([FAILED]),
        contentScreenMode: mode,
      } as PipelineDeps;

      const result = await runIngestion("src", onePage(), null, OPTS, deps);

      expect(result.documentsQuarantined, mode).toBe(1);
      expect(upsertDocumentMock, mode).not.toHaveBeenCalled();
      expect(auditRows().map((r) => r.action)).toEqual(["blocked"]);
      expect(auditRows()[0]!.rejectionReason).toContain("(screen-failed)");
    }
  });

  it("screen-failed refuses even when the policy allows every label involved", async () => {
    const allowAll = testLabelGate({
      ...DEFAULT_POLICY,
      allowedLabelIds: [OPEN.id, INTERNAL.id, RESTRICTED.id, SECRET.id],
    });
    for (const mode of ["enforce", "report"] as const) {
      vi.clearAllMocks();
      const deps = {
        ...makeDeps(),
        labelGate: allowAll,
        contentScreen: screenReturning([
          { category: "screen-failed", locator: "provider:http" },
        ]),
        contentScreenMode: mode,
      } as PipelineDeps;
      await runIngestion("src", onePage(), null, OPTS, deps);
      expect(upsertDocumentMock, mode).not.toHaveBeenCalled();
      expect(auditRows()[0]!.rejectionReason, mode).toContain(
        "(screen-failed)",
      );
    }
  });

  it("report mode records a flag and indexes the document", async () => {
    const deps = {
      ...makeDeps(),
      contentScreen: screenReturning([NAME_HIT]),
      contentScreenMode: "report",
    } as PipelineDeps;

    const result = await runIngestion("src", onePage(), null, OPTS, deps);

    expect(result.documentsQuarantined).toBe(0);
    expect(upsertDocumentMock).toHaveBeenCalled();
    const flagged = auditRows().filter(
      (r) => r.action === "client-screen-flagged",
    );
    expect(flagged).toHaveLength(1);
    expect(flagged[0]!.rejectionReason).toBe(
      "content screen (report mode): protected-term",
    );
  });

  it("indexes normally when the screen is clean, and when it is off", async () => {
    const clean = screenReturning([]);
    const r1 = await runIngestion("src", onePage(), null, OPTS, {
      ...makeDeps(),
      contentScreen: clean,
    } as PipelineDeps);
    expect(r1.documentsQuarantined).toBe(0);
    expect(clean.seen).toHaveLength(1);

    const r2 = await runIngestion("src", onePage(), null, OPTS, makeDeps());
    expect(r2.documentsQuarantined).toBe(0);
  });

  it("screens the title and body that would be indexed", async () => {
    const clean = screenReturning([]);
    await runIngestion("src", onePage(), null, OPTS, {
      ...makeDeps(),
      contentScreen: clean,
    } as PipelineDeps);
    expect(clean.seen[0]).toContain("doc-a");
    expect(clean.seen[0]).toContain("body");
  });
});
