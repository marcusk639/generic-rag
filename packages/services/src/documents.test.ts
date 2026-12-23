import { beforeEach, describe, expect, it, vi } from "vitest";
import { ADMIN_SCOPE, NotFoundError } from "@rag/core";
import type { AuthorizationScope } from "@rag/core";
import { FakeObjectStore } from "@rag/test-fixtures";
import { ADMIN_CALLER } from "./ask.test-harness.js";
import { getDocumentById, getDocumentDownload } from "./documents.js";
import type { ServiceDeps } from "./deps.js";

const { getDocumentMock, isDocumentServableMock, getDocumentLabelMock } =
  vi.hoisted(() => ({
    getDocumentMock: vi.fn(),
    isDocumentServableMock: vi.fn(),
    getDocumentLabelMock: vi.fn(),
  }));

vi.mock("@rag/db", () => ({
  getDocument: getDocumentMock,
  isDocumentServable: isDocumentServableMock,
  // The per-document ACL is pinned in `documents.acl.test.ts`.
  isDocumentReadableBy: vi.fn(async () => true),
  getDocumentLabel: getDocumentLabelMock,
  // Download audit rows are pinned in `documents.download.test.ts`.
  logAskEvent: vi.fn(async () => {}),
}));

beforeEach(() => {
  vi.clearAllMocks();
  isDocumentServableMock.mockResolvedValue(true);
  getDocumentLabelMock.mockResolvedValue({
    id: "l-open",
    name: "Open",
    exposeSourceUrl: false,
  });
});

function makeObjectStore() {
  const store = new FakeObjectStore(
    new Map([[ROW.storageKey, Buffer.from("file-bytes")]]),
  );
  vi.spyOn(store, "get");
  return store;
}

function makeDeps(objectStore: unknown): ServiceDeps {
  return {
    db: {},
    queue: {},
    retriever: {},
    generator: null,
    objectStore,
    logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
    neverAllowLabels: ["secret"],
  } as unknown as ServiceDeps;
}

const ROW = {
  id: "doc-1",
  sourceId: "src-1",
  title: 'Report "Q1"/2026.pdf',
  mimeType: "application/pdf",
  storageKey: "sources/src-1/abc",
  originalSizeBytes: 10,
};

const RESTRICTED: AuthorizationScope = {
  enforcedSourceIds: ["other-src"],
  aclPrincipals: [],
};

describe("getDocumentDownload", () => {
  it("streams the original with a sanitized attachment filename when in scope", async () => {
    getDocumentMock.mockResolvedValue(ROW);
    const objectStore = makeObjectStore();

    const dl = await getDocumentDownload(
      makeDeps(objectStore),
      "doc-1",
      ADMIN_SCOPE,
      ADMIN_CALLER,
    );

    expect(objectStore.get).toHaveBeenCalledWith("sources/src-1/abc");
    expect(dl.contentType).toBe("application/pdf");
    // CR/LF/quotes stripped, path separators replaced — no header injection.
    expect(dl.filename).toBe("Report Q1_2026.pdf");
    expect(dl.contentLength).toBe(10);
  });

  it("404s a document outside the caller's scope (indistinguishable from missing)", async () => {
    getDocumentMock.mockResolvedValue(ROW);
    await expect(
      getDocumentDownload(
        makeDeps(makeObjectStore()),
        "doc-1",
        RESTRICTED,
        ADMIN_CALLER,
      ),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it("404s when the document is missing", async () => {
    getDocumentMock.mockResolvedValue(undefined);
    await expect(
      getDocumentDownload(
        makeDeps(makeObjectStore()),
        "doc-1",
        ADMIN_SCOPE,
        ADMIN_CALLER,
      ),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it("404s when the original was never stored (null storageKey)", async () => {
    getDocumentMock.mockResolvedValue({ ...ROW, storageKey: null });
    await expect(
      getDocumentDownload(
        makeDeps(makeObjectStore()),
        "doc-1",
        ADMIN_SCOPE,
        ADMIN_CALLER,
      ),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it("404s when object storage is disabled (no store)", async () => {
    getDocumentMock.mockResolvedValue(ROW);
    await expect(
      getDocumentDownload(makeDeps(null), "doc-1", ADMIN_SCOPE, ADMIN_CALLER),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
  it("refuses to serve the original of a document that had identifiers redacted", async () => {
    getDocumentMock.mockResolvedValue({
      ...ROW,
      metadata: { redactedIdentifierCount: 2 },
    });
    const objectStore = makeObjectStore();

    await expect(
      getDocumentDownload(
        makeDeps(objectStore),
        "doc-1",
        ADMIN_SCOPE,
        ADMIN_CALLER,
      ),
    ).rejects.toThrow(NotFoundError);
    expect(objectStore.get).not.toHaveBeenCalled();
  });
});

describe("the sensitivity-label boundary on direct document reads", () => {
  const FULL_ROW = {
    ...ROW,
    metadata: { title: "t", url: "https://example.com/x", author: "a" },
    markdown: "body",
    labelId: "l-open",
    gateLabelIds: ["l-open"],
    quarantinedAt: null,
    quarantineReason: null,
  };

  it("404s a document whose label the current policy does not serve, checking with the ceiling", async () => {
    getDocumentMock.mockResolvedValue(FULL_ROW);
    isDocumentServableMock.mockResolvedValue(false);
    const deps = makeDeps(makeObjectStore());
    await expect(
      getDocumentById(deps, "doc-1", ADMIN_SCOPE),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      getDocumentDownload(deps, "doc-1", ADMIN_SCOPE, ADMIN_CALLER),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(isDocumentServableMock).toHaveBeenCalledWith(deps.db, "doc-1", [
      "secret",
    ]);
  });

  it("returns the label name, gates the url on the label, and drops internal label columns", async () => {
    getDocumentMock.mockResolvedValue(FULL_ROW);
    const doc = await getDocumentById(
      makeDeps(makeObjectStore()),
      "doc-1",
      ADMIN_SCOPE,
    );
    expect(doc.sensitivityLabel).toBe("Open");
    expect(doc.metadata).not.toHaveProperty("url");
    expect(doc.metadata).not.toHaveProperty("author");
    for (const key of [
      "labelId",
      "gateLabelIds",
      "quarantinedAt",
      "quarantineReason",
    ]) {
      expect(doc).not.toHaveProperty(key);
    }
  });

  it("exposes the url when the label allows it", async () => {
    getDocumentMock.mockResolvedValue(FULL_ROW);
    getDocumentLabelMock.mockResolvedValue({
      id: "l-open",
      name: "Open",
      exposeSourceUrl: true,
    });
    const doc = await getDocumentById(
      makeDeps(makeObjectStore()),
      "doc-1",
      ADMIN_SCOPE,
    );
    expect(doc.metadata.url).toBe("https://example.com/x");
  });

  it("checks scope before the label, so an out-of-scope id costs no label query", async () => {
    getDocumentMock.mockResolvedValue(FULL_ROW);
    await expect(
      getDocumentById(makeDeps(makeObjectStore()), "doc-1", RESTRICTED),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(isDocumentServableMock).not.toHaveBeenCalled();
  });
});
