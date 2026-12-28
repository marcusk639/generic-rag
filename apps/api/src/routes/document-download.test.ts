import { Readable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import pino from "pino";
import type { Config } from "@rag/core";
import type { NewAuditLog } from "@rag/db";
import type { CoreDeps } from "@rag/runtime";
import { buildServer } from "../server.js";

/**
 * GET /documents/:id/download through the real route, error handler and
 * `@rag/services`; only the document reads, the audit insert and the object
 * store are faked. The complete ok row is pinned in `audit-row.test.ts`.
 */

const { getDocumentMock } = vi.hoisted(() => ({ getDocumentMock: vi.fn() }));

vi.mock("@rag/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rag/db")>()),
  getDocument: getDocumentMock,
  isDocumentServable: async () => true,
  isDocumentReadableBy: async () => true,
}));

const SRC_A = "11111111-1111-1111-1111-111111111111";
const SRC_B = "22222222-2222-2222-2222-222222222222";
const DOC_ID = "33333333-3333-3333-3333-333333333333";
const ADMIN_TOKEN = "admin-token-aaaaaaaa";
const SCOPED_B_TOKEN = "scoped-b-token-bbbbbbbb";

const ROW = {
  id: DOC_ID,
  sourceId: SRC_A,
  title: "Refund policy.pdf",
  mimeType: "application/pdf",
  storageKey: `sources/${SRC_A}/abc`,
  originalSizeBytes: null,
  metadata: {},
};

beforeEach(() => {
  vi.clearAllMocks();
  getDocumentMock.mockResolvedValue({ ...ROW });
});

/** A body stream whose fate the test can observe. */
function trackedBody() {
  return Readable.from([Buffer.from("file-bytes")]);
}

async function harness(
  opts: { objectStore?: "fake" | null; body?: Readable } = {},
) {
  const rows: NewAuditLog[] = [];
  const db = {
    select: () => ({ from: () => ({ where: async () => [] }) }),
    insert: () => ({
      values: (row: NewAuditLog) => {
        rows.push(row);
        return Promise.resolve();
      },
    }),
  };
  const body = opts.body ?? trackedBody();
  const deps = {
    db,
    queue: {},
    retriever: {},
    embedder: { name: "e", model: "m" },
    generator: null,
    logger: pino({ level: "silent" }),
    close: async () => {},
    auditLogContent: "none",
    generationModel: null,
    protectedTermHasher: null,
    neverAllowLabels: [],
    objectStore:
      opts.objectStore === null
        ? null
        : { location: "fake://test", get: async () => ({ body }) },
  } as unknown as CoreDeps;
  const app = await buildServer({
    config: {
      api: {
        tokens: [ADMIN_TOKEN],
        principals: [{ token: SCOPED_B_TOKEN, allowedSourceIds: [SRC_B] }],
      },
      auth: { provider: "composite", internalScopeSecrets: [] },
      retrieval: { defaultTopK: 8 },
    } as unknown as Config,
    logger: pino({ level: "silent" }),
    deps,
  });
  await app.ready();
  return { app, rows, body };
}

function download(
  app: Awaited<ReturnType<typeof harness>>["app"],
  token: string,
  channel = "teams",
) {
  return app.inject({
    method: "GET",
    url: `/documents/${DOC_ID}/download`,
    headers: { authorization: `Bearer ${token}`, "x-rag-channel": channel },
  });
}

/** The refusal row: no source, because access never admitted the document. */
function notFoundRow(channel: string) {
  return expect.objectContaining({
    endpoint: "download",
    channel,
    outcome: "error",
    errorCode: "NOT_FOUND",
    sourceIds: [],
    docIds: [DOC_ID],
    retrievedCount: 0,
  });
}

describe("GET /documents/:id/download — refusals", () => {
  it("answers an out-of-scope document exactly like a missing id, auditing each", async () => {
    const scoped = await harness();
    const missing = await harness();
    try {
      const outOfScope = await download(scoped.app, SCOPED_B_TOKEN);
      getDocumentMock.mockResolvedValue(undefined);
      const absent = await download(missing.app, ADMIN_TOKEN);

      expect(outOfScope.statusCode).toBe(404);
      expect(absent.statusCode).toBe(404);
      expect(outOfScope.body).toBe(absent.body);
      expect(outOfScope.json().error.code).toBe("NOT_FOUND");

      expect(scoped.rows).toEqual([notFoundRow("teams")]);
      expect(scoped.rows[0]!.principalKind).toBe("scoped");
      expect(missing.rows).toEqual([notFoundRow("teams")]);
    } finally {
      await scoped.app.close();
      await missing.app.close();
    }
  });

  it("answers 404 and writes a row when no object store is configured", async () => {
    const { app, rows } = await harness({ objectStore: null });
    try {
      const res = await download(app, ADMIN_TOKEN, "web");
      expect(res.statusCode).toBe(404);
      expect(res.json().error.code).toBe("NOT_FOUND");
      expect(rows).toEqual([notFoundRow("web")]);
    } finally {
      await app.close();
    }
  });
});

describe("GET /documents/:id/download — non-ASCII titles", () => {
  it.each([
    ["日本語の報告書.pdf", "_______.pdf"],
    ["Prix €.pdf", "Prix _.pdf"],
    ["Café menu.pdf", "Caf_ menu.pdf"],
  ])(
    "serves %s with an ASCII filename and an RFC 6266 filename*",
    async (title, fallback) => {
      getDocumentMock.mockResolvedValue({ ...ROW, title });
      const { app } = await harness();
      try {
        const res = await download(app, ADMIN_TOKEN);
        expect(res.statusCode).toBe(200);
        expect(res.body).toBe("file-bytes");
        expect(res.headers["content-disposition"]).toBe(
          `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(title)}`,
        );
      } finally {
        await app.close();
      }
    },
  );

  it("keeps the plain header for an ASCII title", async () => {
    const { app } = await harness();
    try {
      const res = await download(app, ADMIN_TOKEN);
      expect(res.headers["content-disposition"]).toBe(
        'attachment; filename="Refund policy.pdf"',
      );
    } finally {
      await app.close();
    }
  });
});

describe("GET /documents/:id/download — a failure after the stream is open", () => {
  it("destroys the storage stream and keeps an error listener on it", async () => {
    // A content type Node refuses as a header value fails the response after
    // the object was opened: the stream must not be left open and listener-less.
    getDocumentMock.mockResolvedValue({ ...ROW, mimeType: "text/plain\u0001" });
    const body = trackedBody();
    const { app } = await harness({ body });
    try {
      const res = await download(app, ADMIN_TOKEN);
      expect(res.statusCode).toBe(500);
      expect(body.destroyed).toBe(true);
      expect(body.listenerCount("error")).toBeGreaterThan(0);
      // A late stream error must not become an uncaught exception.
      expect(() => body.emit("error", new Error("late"))).not.toThrow();
    } finally {
      await app.close();
    }
  });
});
