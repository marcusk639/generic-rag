import { beforeEach, describe, expect, it, vi } from "vitest";
import { ADMIN_SCOPE, NotFoundError, type AuthorizationScope } from "@rag/core";
import { FakeObjectStore } from "@rag/test-fixtures";
import { ADMIN_CALLER, auditDb } from "./ask.test-harness.js";
import type { ServiceDeps } from "./deps.js";
import {
  getDocumentById,
  getDocumentDownload,
  getDocumentDownloadLink,
} from "./documents.js";

/**
 * The per-document ACL on the fetch-by-id boundaries. The SQL of
 * `isDocumentReadableBy` is pinned against Postgres in
 * `packages/db/src/acl-enforcement.live.test.ts`; this file pins that every
 * service read asks it, with the scope's principals, before anything is served.
 */
const { getDocumentMock, isDocumentServableMock, isDocumentReadableByMock } =
  vi.hoisted(() => ({
    getDocumentMock: vi.fn(),
    isDocumentServableMock: vi.fn(),
    isDocumentReadableByMock: vi.fn(),
  }));

vi.mock("@rag/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rag/db")>()),
  getDocument: getDocumentMock,
  isDocumentServable: isDocumentServableMock,
  isDocumentReadableBy: isDocumentReadableByMock,
  getDocumentLabel: vi.fn(async () => null),
}));

const DOC_ID = "doc-1";
const KEY = "sources/src-1/abc";
const ROW = {
  id: DOC_ID,
  sourceId: "src-1",
  title: "report.pdf",
  mimeType: "application/pdf",
  storageKey: KEY,
  originalSizeBytes: 10,
  metadata: {},
  aclMode: "document",
  aclSyncedAt: new Date(),
};
const U1 = "user:11111111-1111-1111-1111-111111111111";
const GRANTED: AuthorizationScope = {
  enforcedSourceIds: ["src-1"],
  aclPrincipals: [U1],
};
const OTHER: AuthorizationScope = {
  enforcedSourceIds: ["src-1"],
  aclPrincipals: ["user:22222222-2222-2222-2222-222222222222"],
};
const NO_SUBJECT: AuthorizationScope = {
  enforcedSourceIds: ["src-1"],
  aclPrincipals: [],
};

function deps(store = new FakeObjectStore(new Map([[KEY, Buffer.from("x")]]))) {
  vi.spyOn(store, "get");
  return {
    deps: {
      db: auditDb().db,
      objectStore: store,
      signedUrlTtlSeconds: 300,
      logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
      neverAllowLabels: [],
      auditLogContent: "full",
    } as unknown as ServiceDeps,
    store,
  };
}

/** Grants exactly the documents a principal in `allowed` may read. */
function grant(allowed: readonly string[]) {
  isDocumentReadableByMock.mockImplementation(
    async (_db: unknown, _id: string, principals: readonly string[] | null) =>
      principals === null || principals.some((p) => allowed.includes(p)),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  getDocumentMock.mockResolvedValue(ROW);
  isDocumentServableMock.mockResolvedValue(true);
  grant([U1]);
});

const READS: [
  string,
  (d: ServiceDeps, s: AuthorizationScope) => Promise<unknown>,
][] = [
  ["getDocumentById", (d, s) => getDocumentById(d, DOC_ID, s)],
  [
    "getDocumentDownload",
    (d, s) => getDocumentDownload(d, DOC_ID, s, ADMIN_CALLER),
  ],
  [
    "getDocumentDownloadLink",
    (d, s) => getDocumentDownloadLink(d, DOC_ID, s, ADMIN_CALLER),
  ],
];

describe.each(READS)(
  "%s refuses a document the caller cannot read",
  (_name, read) => {
    it("serves the principal it is granted to", async () => {
      const { deps: d } = deps();
      await expect(read(d, GRANTED)).resolves.toBeDefined();
      expect(isDocumentReadableByMock).toHaveBeenCalledWith(d.db, DOC_ID, [U1]);
    });

    it("another user gets the same NotFoundError as a missing id", async () => {
      const { deps: d, store } = deps();
      await expect(read(d, OTHER)).rejects.toThrow(
        new NotFoundError(`Document ${DOC_ID} not found`),
      );
      expect(store.get).not.toHaveBeenCalled();
      // The label check is not even reached.
      expect(isDocumentServableMock).not.toHaveBeenCalled();
    });

    it("a scope without subject reads no document-mode row", async () => {
      const { deps: d } = deps();
      await expect(read(d, NO_SUBJECT)).rejects.toBeInstanceOf(NotFoundError);
      expect(isDocumentReadableByMock).toHaveBeenCalledWith(d.db, DOC_ID, []);
    });

    it("a source-scoped scope with a null ACL fails closed", async () => {
      const { deps: d } = deps();
      await expect(
        read(d, { enforcedSourceIds: ["src-1"], aclPrincipals: null }),
      ).rejects.toBeInstanceOf(NotFoundError);
      expect(isDocumentReadableByMock).toHaveBeenCalledWith(d.db, DOC_ID, []);
    });

    it("admin reads it (null principals)", async () => {
      const { deps: d } = deps();
      await expect(read(d, ADMIN_SCOPE)).resolves.toBeDefined();
      expect(isDocumentReadableByMock).toHaveBeenCalledWith(d.db, DOC_ID, null);
    });
  },
);

it("getDocumentById does not return the internal ACL columns", async () => {
  const { deps: d } = deps();
  const doc = await getDocumentById(d, DOC_ID, GRANTED);
  expect(doc).not.toHaveProperty("aclMode");
  expect(doc).not.toHaveProperty("aclSyncedAt");
});
