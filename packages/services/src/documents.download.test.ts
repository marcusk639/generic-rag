import { Readable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ADMIN_SCOPE,
  NotFoundError,
  ObjectNotFoundError,
  ObjectStoreError,
  OriginalTooLargeError,
  SignedUrlUnavailableError,
  ValidationError,
  type AuthorizationScope,
  type ObjectStore,
} from "@rag/core";
import type { NewAuditLog } from "@rag/db";
import { FakeObjectStore } from "@rag/test-fixtures";
import { ADMIN_CALLER, auditDb } from "./ask.test-harness.js";
import type { AuditCaller } from "./audit.js";
import type { ServiceDeps } from "./deps.js";
import { NO_QUESTION_HASH } from "./download-audit.js";
import { getDocumentDownload, getDocumentDownloadLink } from "./documents.js";

const { getDocumentMock, isDocumentServableMock } = vi.hoisted(() => ({
  getDocumentMock: vi.fn(),
  isDocumentServableMock: vi.fn(),
}));

// Only the document reads are faked: the audit row goes through the real
// `logAskEvent` into `auditDb`.
vi.mock("@rag/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rag/db")>()),
  getDocument: getDocumentMock,
  isDocumentServable: isDocumentServableMock,
  // The per-document ACL is pinned in `documents.acl.test.ts`.
  isDocumentReadableBy: vi.fn(async () => true),
}));

const DOC_ID = "doc-1";
const SOURCE_ID = "src-1";
const KEY = "sources/src-1/abc";
const ROW = {
  id: DOC_ID,
  sourceId: SOURCE_ID,
  title: 'Report "Q1"/2026.pdf',
  mimeType: "application/pdf",
  storageKey: KEY,
  originalSizeBytes: 10,
  metadata: {},
};
const RESTRICTED: AuthorizationScope = {
  enforcedSourceIds: ["other-src"],
  aclPrincipals: [],
};
const NOT_FOUND = `Document ${DOC_ID} not found`;
const NOT_STORED = `Original file for document ${DOC_ID} is not available for download`;
/** Provider text: names an account and a request id. Must never leave. */
const PROVIDER_TEXT = "AccountName=acme-prod RequestId=req-7f3a";

beforeEach(() => {
  vi.clearAllMocks();
  getDocumentMock.mockResolvedValue(ROW);
  isDocumentServableMock.mockResolvedValue(true);
});

function setup(
  opts: {
    store?: ObjectStore | null;
    ttl?: number | null;
    db?: ServiceDeps["db"];
  } = {},
) {
  const { db, rows } = auditDb();
  const store =
    opts.store === undefined
      ? new FakeObjectStore(new Map([[KEY, Buffer.from("file-bytes")]]))
      : opts.store;
  const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn() };
  const deps = {
    db: opts.db ?? db,
    queue: {},
    retriever: {},
    generator: null,
    objectStore: store,
    signedUrlTtlSeconds: "ttl" in opts ? opts.ttl : 300,
    logger,
    neverAllowLabels: [],
    sensitivePolicy: "block",
    sensitivePatternSets: [],
    // Configured, and still not recorded: a download embeds nothing.
    embedder: { name: "test-embedder", model: "test-embedding-model" },
    auditLogContent: "full",
    generationModel: "test-generation-model",
  } as unknown as ServiceDeps;
  return { deps, rows, logger, store };
}

/** The audit write is fire-and-forget; let it settle. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

type Fetch = (
  deps: ServiceDeps,
  scope?: AuthorizationScope,
  caller?: AuditCaller,
) => Promise<unknown>;

const FETCHES: [string, "download" | "download_link", Fetch][] = [
  [
    "getDocumentDownload",
    "download",
    (deps, scope = ADMIN_SCOPE, caller = ADMIN_CALLER) =>
      getDocumentDownload(deps, DOC_ID, scope, caller),
  ],
  [
    "getDocumentDownloadLink",
    "download_link",
    (deps, scope = ADMIN_SCOPE, caller = ADMIN_CALLER) =>
      getDocumentDownloadLink(deps, DOC_ID, scope, caller),
  ],
];

/** The row an attempt writes, for the fields every row shares. */
function expectedRow(
  endpoint: "download" | "download_link",
  outcome: { ok: true } | { errorCode: string; sourceIds: string[] },
): NewAuditLog {
  const ok = "ok" in outcome;
  return {
    principalKind: "admin",
    principalSources: null,
    principalSubject: null,
    questionHash: "none",
    channel: "api",
    model: null,
    embeddingProvider: null,
    embeddingModel: null,
    sourceIds: ok ? [SOURCE_ID] : outcome.sourceIds,
    chunkIds: [],
    docIds: [DOC_ID],
    retrievedCount: ok ? 1 : 0,
    endpoint,
    topScore: null,
    answerId: null,
    questionText: null,
    answerText: null,
    consumerId: null,
    consumerPromptId: null,
    sourcePromptId: null,
    sourcePromptIds: null,
    systemPromptSha256: null,
    outcome: ok ? "ok" : "error",
    errorCode: ok ? null : outcome.errorCode,
    screenedOutCount: null,
  };
}

describe("one access decision for inline and link delivery", () => {
  const REFUSALS: [
    string,
    () => Partial<Parameters<typeof setup>[0]>,
    AuthorizationScope,
    string,
  ][] = [
    [
      "a missing id",
      () => (getDocumentMock.mockResolvedValue(undefined), {}),
      ADMIN_SCOPE,
      NOT_FOUND,
    ],
    ["an out-of-scope source", () => ({}), RESTRICTED, NOT_FOUND],
    [
      "a label the policy does not serve",
      () => (isDocumentServableMock.mockResolvedValue(false), {}),
      ADMIN_SCOPE,
      NOT_FOUND,
    ],
    [
      "a redacted original",
      () => (
        getDocumentMock.mockResolvedValue({
          ...ROW,
          metadata: { redactedIdentifierCount: 2 },
        }),
        {}
      ),
      ADMIN_SCOPE,
      NOT_STORED,
    ],
    [
      "an original never stored",
      () => (
        getDocumentMock.mockResolvedValue({ ...ROW, storageKey: null }),
        {}
      ),
      ADMIN_SCOPE,
      NOT_STORED,
    ],
    ["storage disabled", () => ({ store: null }), ADMIN_SCOPE, NOT_STORED],
  ];

  it.each(REFUSALS)(
    "refuses %s identically on both paths, and audits each",
    async (_case, arrange, scope, message) => {
      const messages: string[] = [];
      for (const [, endpoint, fetch] of FETCHES) {
        const { deps, rows, store } = setup(arrange());
        const get = store ? vi.spyOn(store, "get") : null;
        const err = await fetch(deps, scope).catch((e: unknown) => e);
        await settle();
        expect(err).toBeInstanceOf(NotFoundError);
        messages.push((err as Error).message);
        expect(get?.mock.calls ?? []).toEqual([]);
        expect(rows).toEqual([
          expectedRow(endpoint, { errorCode: "NOT_FOUND", sourceIds: [] }),
        ]);
      }
      expect(messages).toEqual([message, message]);
    },
  );

  // Access is decided before the links-disabled check, so with links off a
  // refused document is still the indistinguishable 404, never a 501 that
  // would tell a scoped caller the document exists.
  it.each(REFUSALS.slice(0, 3))(
    "refuses %s as NOT_FOUND on download_link even with signed links disabled",
    async (_case, arrange, scope, message) => {
      const { deps, rows } = setup({ ...arrange(), ttl: null });
      const err = await getDocumentDownloadLink(
        deps,
        DOC_ID,
        scope,
        ADMIN_CALLER,
      ).catch((e: unknown) => e);
      await settle();
      expect(err).toBeInstanceOf(NotFoundError);
      expect(err).not.toBeInstanceOf(SignedUrlUnavailableError);
      expect((err as Error).message).toBe(message);
      expect(rows).toEqual([
        expectedRow("download_link", { errorCode: "NOT_FOUND", sourceIds: [] }),
      ]);
    },
  );

  it.each(FETCHES)(
    "%s rejects a malformed caller before any read, writing no row",
    async (_name, _endpoint, fetch) => {
      const { deps, rows } = setup();
      // `undefined` would pick up the test default, so pass a malformed caller.
      await expect(
        fetch(deps, ADMIN_SCOPE, { channel: "api" } as unknown as AuditCaller),
      ).rejects.toThrow(TypeError);
      await settle();
      expect(getDocumentMock).not.toHaveBeenCalled();
      expect(rows).toEqual([]);
    },
  );
});

describe("getDocumentDownload", () => {
  it("streams the original and writes one ok `download` row", async () => {
    const { deps, rows } = setup();
    const dl = await getDocumentDownload(
      deps,
      DOC_ID,
      ADMIN_SCOPE,
      ADMIN_CALLER,
    );
    await settle();
    expect(dl.filename).toBe("Report Q1_2026.pdf");
    expect(dl.contentType).toBe("application/pdf");
    expect(rows).toEqual([expectedRow("download", { ok: true })]);
    expect(rows[0]!.questionHash).toBe(NO_QUESTION_HASH);
  });

  it("cuts a long title by code point, never leaving half an emoji", async () => {
    getDocumentMock.mockResolvedValue({
      ...ROW,
      title: `${"a".repeat(199)}\u{1F600}tail.pdf`,
    });
    const { deps } = setup();
    const dl = await getDocumentDownload(
      deps,
      DOC_ID,
      ADMIN_SCOPE,
      ADMIN_CALLER,
    );
    await settle();
    expect(dl.filename).toBe(`${"a".repeat(199)}\u{1F600}`);
    expect(() => encodeURIComponent(dl.filename)).not.toThrow();
  });

  it("records the caller's principal and channel", async () => {
    const { deps, rows } = setup();
    const caller: AuditCaller = {
      principal: {
        kind: "scoped",
        allowedSourceIds: [SOURCE_ID],
        subject: "aad-oid-1",
      },
      channel: "mcp",
    };
    await getDocumentDownload(
      deps,
      DOC_ID,
      { enforcedSourceIds: [SOURCE_ID], aclPrincipals: [] },
      caller,
    );
    await settle();
    expect(rows).toEqual([
      {
        ...expectedRow("download", { ok: true }),
        principalKind: "scoped",
        principalSources: [SOURCE_ID],
        principalSubject: "aad-oid-1",
        channel: "mcp",
      },
    ]);
  });

  it("maps a store's ObjectNotFoundError to the not-stored NotFoundError", async () => {
    const { deps, rows } = setup({ store: new FakeObjectStore(new Map()) });
    const err = await getDocumentDownload(
      deps,
      DOC_ID,
      ADMIN_SCOPE,
      ADMIN_CALLER,
    ).catch((e: unknown) => e);
    await settle();
    expect(err).toBeInstanceOf(NotFoundError);
    expect(err).not.toBeInstanceOf(ObjectNotFoundError);
    expect((err as Error).message).toBe(NOT_STORED);
    expect(rows).toEqual([
      expectedRow("download", {
        errorCode: "NOT_FOUND",
        sourceIds: [SOURCE_ID],
      }),
    ]);
  });

  it("lets a storage outage propagate, audits OBJECT_STORE_ERROR, and logs no provider text", async () => {
    const { deps, rows, store, logger } = setup();
    vi.spyOn(store!, "get").mockRejectedValue(
      new ObjectStoreError(new Error(PROVIDER_TEXT)),
    );
    await expect(
      getDocumentDownload(deps, DOC_ID, ADMIN_SCOPE, ADMIN_CALLER),
    ).rejects.toBeInstanceOf(ObjectStoreError);
    await settle();
    expect(rows).toEqual([
      expectedRow("download", {
        errorCode: "OBJECT_STORE_ERROR",
        sourceIds: [SOURCE_ID],
      }),
    ]);
    expect(
      JSON.stringify([
        rows,
        logger.error.mock.calls,
        logger.warn.mock.calls,
        logger.info.mock.calls,
      ]),
    ).not.toContain("acme-prod");
  });

  it("refuses a known size over maxBytes before opening the object", async () => {
    getDocumentMock.mockResolvedValue({ ...ROW, originalSizeBytes: 11 });
    const { deps, rows, store } = setup();
    const get = vi.spyOn(store!, "get");
    await expect(
      getDocumentDownload(deps, DOC_ID, ADMIN_SCOPE, ADMIN_CALLER, {
        maxBytes: 10,
      }),
    ).rejects.toBeInstanceOf(OriginalTooLargeError);
    await settle();
    expect(get).not.toHaveBeenCalled();
    expect(rows).toEqual([
      expectedRow("download", {
        errorCode: "ORIGINAL_TOO_LARGE",
        sourceIds: [SOURCE_ID],
      }),
    ]);
  });

  it("falls back to the store's contentLength when the row has no size, and closes the stream", async () => {
    getDocumentMock.mockResolvedValue({ ...ROW, originalSizeBytes: null });
    const { deps, rows, store } = setup();
    const body = Readable.from([Buffer.alloc(50)]);
    vi.spyOn(store!, "get").mockResolvedValue({ body, contentLength: 50 });
    await expect(
      getDocumentDownload(deps, DOC_ID, ADMIN_SCOPE, ADMIN_CALLER, {
        maxBytes: 10,
      }),
    ).rejects.toBeInstanceOf(OriginalTooLargeError);
    await settle();
    expect(body.destroyed).toBe(true);
    expect(rows).toEqual([
      expectedRow("download", {
        errorCode: "ORIGINAL_TOO_LARGE",
        sourceIds: [SOURCE_ID],
      }),
    ]);
  });

  it("serves a file at exactly maxBytes", async () => {
    const { deps, rows } = setup();
    await getDocumentDownload(deps, DOC_ID, ADMIN_SCOPE, ADMIN_CALLER, {
      maxBytes: 10,
    });
    await settle();
    expect(rows).toEqual([expectedRow("download", { ok: true })]);
  });

  it("still serves the file when the audit write fails, logging no driver text", async () => {
    const failing = {
      insert: () => ({
        values: async () => {
          throw Object.assign(
            new Error(`insert failed: ${DOC_ID} ${PROVIDER_TEXT}`),
            { code: "57P01" },
          );
        },
      }),
    } as unknown as ServiceDeps["db"];
    const { deps, logger } = setup({ db: failing });
    const dl = await getDocumentDownload(
      deps,
      DOC_ID,
      ADMIN_SCOPE,
      ADMIN_CALLER,
    );
    await settle();
    expect(dl.filename).toBe("Report Q1_2026.pdf");
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({
        endpoint: "download",
        outcome: "ok",
        channel: "api",
        code: "57P01",
      }),
      "audit log failed",
    );
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain("acme-prod");
  });
});

describe("getDocumentDownloadLink", () => {
  it("issues a link with a sanitized filename and writes one ok `download_link` row", async () => {
    const { deps, rows, store } = setup();
    const sign = vi.spyOn(store as FakeObjectStore, "createSignedReadUrl");
    const link = await getDocumentDownloadLink(
      deps,
      DOC_ID,
      ADMIN_SCOPE,
      ADMIN_CALLER,
    );
    await settle();
    expect(sign).toHaveBeenCalledWith(KEY, {
      expiresInSeconds: 300,
      downloadFilename: "Report Q1_2026.pdf",
      contentType: "application/pdf",
    });
    expect(link).toEqual({
      url: expect.stringContaining("https://fake.invalid/"),
      expiresAt: expect.any(Date),
      filename: "Report Q1_2026.pdf",
      contentType: "application/pdf",
      sizeBytes: 10,
    });
    expect(rows).toEqual([expectedRow("download_link", { ok: true })]);
  });

  it.each([
    ["above the configured TTL is clamped down", 9999, 300],
    ["below the configured TTL is honoured", 60, 60],
    ["equal to the configured TTL is honoured", 300, 300],
  ])("a requested lifetime %s", async (_case, requested, expected) => {
    const { deps, store } = setup();
    const sign = vi.spyOn(store as FakeObjectStore, "createSignedReadUrl");
    await getDocumentDownloadLink(deps, DOC_ID, ADMIN_SCOPE, ADMIN_CALLER, {
      expiresInSeconds: requested,
    });
    expect(sign.mock.calls[0]![1].expiresInSeconds).toBe(expected);
  });

  it.each([
    [
      "a document under per-document ACL is clamped",
      "document",
      3600,
      undefined,
      300,
    ],
    [
      "a per-document ACL link may still be shortened",
      "document",
      3600,
      60,
      60,
    ],
    [
      "a per-document ACL request above the cap is clamped",
      "document",
      3600,
      9999,
      300,
    ],
    [
      "a source-mode document keeps the configured TTL",
      "source",
      3600,
      undefined,
      3600,
    ],
  ])("%s", async (_case, aclMode, ttl, requested, expected) => {
    getDocumentMock.mockResolvedValue({ ...ROW, aclMode });
    const { deps, store } = setup({ ttl });
    const sign = vi.spyOn(store as FakeObjectStore, "createSignedReadUrl");
    const link = await getDocumentDownloadLink(
      deps,
      DOC_ID,
      ADMIN_SCOPE,
      ADMIN_CALLER,
      requested === undefined ? {} : { expiresInSeconds: requested },
    );
    expect(sign.mock.calls[0]![1].expiresInSeconds).toBe(expected);
    // The reported expiry is the signed one, i.e. the clamped one.
    expect(link.expiresAt).toEqual(
      (await sign.mock.results[0]!.value).expiresAt,
    );
  });

  it.each([0, -5, 1.5, Number.NaN])(
    "rejects a requested lifetime of %s without signing, and audits it",
    async (requested) => {
      const { deps, rows, store } = setup();
      const sign = vi.spyOn(store as FakeObjectStore, "createSignedReadUrl");
      await expect(
        getDocumentDownloadLink(deps, DOC_ID, ADMIN_SCOPE, ADMIN_CALLER, {
          expiresInSeconds: requested,
        }),
      ).rejects.toBeInstanceOf(ValidationError);
      await settle();
      expect(sign).not.toHaveBeenCalled();
      expect(rows).toEqual([
        expectedRow("download_link", {
          errorCode: "VALIDATION_ERROR",
          sourceIds: [SOURCE_ID],
        }),
      ]);
    },
  );

  it.each([
    ["signed links are disabled (null)", { ttl: null }],
    ["signed links are disabled (absent)", { ttl: undefined }],
    [
      "the store cannot sign",
      {
        store: {
          location: "nosign://x",
          put: vi.fn(),
          get: vi.fn(),
          delete: vi.fn(),
        } as unknown as ObjectStore,
      },
    ],
  ])(
    "throws SignedUrlUnavailableError when %s, and audits it",
    async (_case, opts) => {
      const { deps, rows } = setup(opts);
      await expect(
        getDocumentDownloadLink(deps, DOC_ID, ADMIN_SCOPE, ADMIN_CALLER),
      ).rejects.toBeInstanceOf(SignedUrlUnavailableError);
      await settle();
      expect(rows).toEqual([
        expectedRow("download_link", {
          errorCode: "SIGNED_URL_UNAVAILABLE",
          sourceIds: [SOURCE_ID],
        }),
      ]);
    },
  );

  it("lets a signing failure propagate as OBJECT_STORE_ERROR, with no provider text logged", async () => {
    const { deps, rows, store, logger } = setup();
    vi.spyOn(store as FakeObjectStore, "createSignedReadUrl").mockRejectedValue(
      new ObjectStoreError(new Error(PROVIDER_TEXT)),
    );
    await expect(
      getDocumentDownloadLink(deps, DOC_ID, ADMIN_SCOPE, ADMIN_CALLER),
    ).rejects.toBeInstanceOf(ObjectStoreError);
    await settle();
    expect(rows).toEqual([
      expectedRow("download_link", {
        errorCode: "OBJECT_STORE_ERROR",
        sourceIds: [SOURCE_ID],
      }),
    ]);
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain("acme-prod");
  });

  it("never writes the URL to an audit row or a log line, even when the write fails", async () => {
    const ok = setup();
    const link = await getDocumentDownloadLink(
      ok.deps,
      DOC_ID,
      ADMIN_SCOPE,
      ADMIN_CALLER,
    );
    const failing = {
      insert: () => ({
        values: async () => {
          throw new Error("connection reset");
        },
      }),
    } as unknown as ServiceDeps["db"];
    const lost = setup({ db: failing });
    const sign = vi.spyOn(lost.store as FakeObjectStore, "createSignedReadUrl");
    // A link whose row cannot be written is refused (fail closed).
    const refused = await getDocumentDownloadLink(
      lost.deps,
      DOC_ID,
      ADMIN_SCOPE,
      ADMIN_CALLER,
    ).catch((e: unknown) => e);
    await settle();
    expect(refused).toBeInstanceOf(Error);
    const lostUrl = (await sign.mock.results[0]!.value) as { url: string };
    expect(lost.logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ endpoint: "download_link" }),
      "audit log failed",
    );
    const everything = JSON.stringify([
      ok.rows,
      ok.logger.error.mock.calls,
      ok.logger.warn.mock.calls,
      ok.logger.info.mock.calls,
      lost.logger.error.mock.calls,
      lost.logger.warn.mock.calls,
      lost.logger.info.mock.calls,
      (refused as Error).message,
      (refused as Error).stack,
    ]);
    expect(everything).not.toContain(link.url);
    expect(everything).not.toContain(lostUrl.url);
    expect(everything).not.toContain("fake.invalid");
  });
});
