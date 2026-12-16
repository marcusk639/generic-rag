import { afterEach, describe, expect, it, vi } from "vitest";
import pino from "pino";
import type { Config, ObjectStore } from "@rag/core";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../server.js";
import type { CoreDeps } from "@rag/runtime";

/**
 * Route-level coverage for DELETE /sources/:id and POST /sources/:id/documents.
 * Only the DB and queue layers are faked: the real `@rag/services` runs
 * underneath, so these tests pin the observable contract (status, body, what
 * is and is not touched) independently of which layer makes the scope
 * decision.
 */

const calls: string[] = [];

const {
  getSourceMock,
  purgeSourceQueryMock,
  createPendingUploadMock,
  createIngestionJobMock,
  enqueueSyncMock,
} = vi.hoisted(() => ({
  getSourceMock: vi.fn(),
  purgeSourceQueryMock: vi.fn(),
  createPendingUploadMock: vi.fn(),
  createIngestionJobMock: vi.fn(),
  enqueueSyncMock: vi.fn(),
}));

vi.mock("@rag/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@rag/db")>();
  return {
    ...actual,
    getSource: getSourceMock,
    purgeSource: purgeSourceQueryMock,
    createPendingUpload: createPendingUploadMock,
    createIngestionJob: createIngestionJobMock,
    deleteIngestionJob: vi.fn(),
    updateIngestionJob: vi.fn(),
  };
});

vi.mock("@rag/ingestion", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@rag/ingestion")>();
  return { ...actual, enqueueSync: enqueueSyncMock };
});

const SRC_A = "11111111-1111-1111-1111-111111111111";
const SRC_B = "22222222-2222-2222-2222-222222222222";

const ADMIN_TOKEN = "admin-token-aaaaaaaa";
const SCOPED_A_TOKEN = "scoped-a-token-bbbbbbbb";
const DENY_ALL_TOKEN = "deny-all-token-cccccccc";

function sourceRow(id: string, kind: "custom" | "sharepoint") {
  return {
    id,
    kind,
    name: `Source ${id.slice(0, 4)}`,
    config: {},
    cursor: null,
    lastSyncedAt: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
    dataClass: "general" as const,
  };
}

function fakeObjectStore(): ObjectStore & { put: ReturnType<typeof vi.fn> } {
  return {
    location: "test-bucket",
    put: vi.fn(async () => {
      calls.push("put");
    }),
    get: vi.fn(),
    delete: vi.fn(),
  } as unknown as ObjectStore & { put: ReturnType<typeof vi.fn> };
}

function makeDeps(objectStore: ObjectStore | null): CoreDeps {
  return {
    db: {} as CoreDeps["db"],
    queue: {} as CoreDeps["queue"],
    retriever: {} as CoreDeps["retriever"],
    embedder: { name: "test-provider", model: "test-model" },
    generator: null,
    objectStore,
    logger: pino({ level: "silent" }),
    close: async () => {},
  } as unknown as CoreDeps;
}

const config = {
  api: {
    tokens: [ADMIN_TOKEN],
    principals: [
      { token: SCOPED_A_TOKEN, allowedSourceIds: [SRC_A] },
      { token: DENY_ALL_TOKEN, allowedSourceIds: [] },
    ],
  },
  auth: { provider: "static-token" },
  retrieval: { defaultTopK: 8 },
} as unknown as Config;

async function buildApp(
  objectStore: ObjectStore | null = null,
): Promise<FastifyInstance> {
  const app = await buildServer({
    config,
    logger: pino({ level: "silent" }),
    deps: makeDeps(objectStore),
  });
  await app.ready();
  return app;
}

const BOUNDARY = "----rag-test-boundary";

function multipart(filename: string, mimeType: string, content: string) {
  const payload =
    `--${BOUNDARY}\r\n` +
    `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
    `Content-Type: ${mimeType}\r\n\r\n` +
    `${content}\r\n` +
    `--${BOUNDARY}--\r\n`;
  return {
    payload,
    headers: { "content-type": `multipart/form-data; boundary=${BOUNDARY}` },
  };
}

afterEach(() => {
  vi.resetAllMocks();
  calls.length = 0;
});

describe("DELETE /sources/:id", () => {
  async function del(token: string, id: string) {
    const app = await buildApp();
    try {
      return await app.inject({
        method: "DELETE",
        url: `/sources/${id}`,
        headers: { authorization: `Bearer ${token}` },
      });
    } finally {
      await app.close();
    }
  }

  it("purges any source for an admin token (204)", async () => {
    purgeSourceQueryMock.mockResolvedValue({ deleted: true, storageKeys: [] });
    const res = await del(ADMIN_TOKEN, SRC_B);
    expect(res.statusCode).toBe(204);
    expect(purgeSourceQueryMock).toHaveBeenCalledWith(expect.anything(), SRC_B);
  });

  it("purges a source within a scoped token's allow-list (204)", async () => {
    purgeSourceQueryMock.mockResolvedValue({ deleted: true, storageKeys: [] });
    const res = await del(SCOPED_A_TOKEN, SRC_A);
    expect(res.statusCode).toBe(204);
  });

  it("returns 404 for a scoped token outside its allow-list, never purging", async () => {
    const res = await del(SCOPED_A_TOKEN, SRC_B);
    expect(res.statusCode).toBe(404);
    expect(purgeSourceQueryMock).not.toHaveBeenCalled();
  });

  it("returns 404 for a deny-all token, never purging", async () => {
    const res = await del(DENY_ALL_TOKEN, SRC_A);
    expect(res.statusCode).toBe(404);
    expect(purgeSourceQueryMock).not.toHaveBeenCalled();
  });

  it("answers a forbidden source exactly like a missing one", async () => {
    // The forbidden source exists: only the scope check can produce the 404.
    purgeSourceQueryMock.mockResolvedValue({ deleted: true, storageKeys: [] });
    const forbidden = await del(SCOPED_A_TOKEN, SRC_B);
    expect(forbidden.statusCode).toBe(404);
    purgeSourceQueryMock.mockResolvedValue({ deleted: false, storageKeys: [] });
    const missing = await del(ADMIN_TOKEN, SRC_B);
    expect(missing.statusCode).toBe(404);
    expect(forbidden.json()).toEqual(missing.json());
  });
});

describe("POST /sources/:id/sync", () => {
  async function sync(token: string, id: string, payload: object = {}) {
    const app = await buildApp();
    try {
      return await app.inject({
        method: "POST",
        url: `/sources/${id}/sync`,
        headers: { authorization: `Bearer ${token}` },
        payload,
      });
    } finally {
      await app.close();
    }
  }

  function queueSucceeds() {
    getSourceMock.mockImplementation(async (_db: unknown, id: string) =>
      sourceRow(id, "sharepoint"),
    );
    createIngestionJobMock.mockResolvedValue({ id: "ing-1" });
    enqueueSyncMock.mockResolvedValue("job-1");
  }

  it("enqueues any source for an admin token (202)", async () => {
    queueSucceeds();
    const res = await sync(ADMIN_TOKEN, SRC_B, { mode: "full" });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({
      jobId: "job-1",
      ingestionId: "ing-1",
      mode: "full",
    });
    expect(enqueueSyncMock).toHaveBeenCalledWith(expect.anything(), {
      sourceId: SRC_B,
      mode: "full",
      ingestionId: "ing-1",
    });
  });

  it("enqueues a source within a scoped token's allow-list (202)", async () => {
    queueSucceeds();
    const res = await sync(SCOPED_A_TOKEN, SRC_A);
    expect(res.statusCode).toBe(202);
    expect(res.json().mode).toBe("incremental");
  });

  it("returns 404 for a scoped token outside its allow-list, touching nothing", async () => {
    queueSucceeds();
    const res = await sync(SCOPED_A_TOKEN, SRC_B);
    expect(res.statusCode).toBe(404);
    expect(getSourceMock).not.toHaveBeenCalled();
    expect(createIngestionJobMock).not.toHaveBeenCalled();
    expect(enqueueSyncMock).not.toHaveBeenCalled();
  });

  it("returns 404 for a deny-all token, touching nothing", async () => {
    queueSucceeds();
    const res = await sync(DENY_ALL_TOKEN, SRC_A);
    expect(res.statusCode).toBe(404);
    expect(getSourceMock).not.toHaveBeenCalled();
    expect(enqueueSyncMock).not.toHaveBeenCalled();
  });

  it("answers a forbidden source exactly like a missing one", async () => {
    // The forbidden source exists: only the scope check can produce the 404.
    queueSucceeds();
    const forbidden = await sync(SCOPED_A_TOKEN, SRC_B);
    expect(forbidden.statusCode).toBe(404);
    getSourceMock.mockResolvedValue(undefined);
    const missing = await sync(ADMIN_TOKEN, SRC_B);
    expect(missing.statusCode).toBe(404);
    expect(forbidden.json()).toEqual(missing.json());
  });
});

describe("POST /sources/:id/documents", () => {
  async function upload(
    token: string,
    id: string,
    objectStore: ObjectStore | null,
    file = multipart("notes.txt", "text/plain", "hello world"),
  ) {
    const app = await buildApp(objectStore);
    try {
      return await app.inject({
        method: "POST",
        url: `/sources/${id}/documents`,
        headers: { authorization: `Bearer ${token}`, ...file.headers },
        payload: file.payload,
      });
    } finally {
      await app.close();
    }
  }

  it("returns 404 for a scoped token outside its allow-list, touching nothing", async () => {
    const store = fakeObjectStore();
    const res = await upload(SCOPED_A_TOKEN, SRC_B, store);
    expect(res.statusCode).toBe(404);
    expect(getSourceMock).not.toHaveBeenCalled();
    expect(store.put).not.toHaveBeenCalled();
    expect(createPendingUploadMock).not.toHaveBeenCalled();
  });

  it("returns 404 for a deny-all token, touching nothing", async () => {
    const store = fakeObjectStore();
    const res = await upload(DENY_ALL_TOKEN, SRC_A, store);
    expect(res.statusCode).toBe(404);
    expect(getSourceMock).not.toHaveBeenCalled();
    expect(store.put).not.toHaveBeenCalled();
  });

  it("answers a forbidden source exactly like a missing one", async () => {
    // The forbidden source exists: only the scope check can produce the 404.
    getSourceMock.mockResolvedValue(sourceRow(SRC_B, "custom"));
    const forbidden = await upload(SCOPED_A_TOKEN, SRC_B, fakeObjectStore());
    expect(forbidden.statusCode).toBe(404);
    getSourceMock.mockResolvedValue(undefined);
    const missing = await upload(ADMIN_TOKEN, SRC_B, fakeObjectStore());
    expect(missing.statusCode).toBe(404);
    expect(getSourceMock).toHaveBeenCalledWith(expect.anything(), SRC_B);
    expect(forbidden.json()).toEqual(missing.json());
  });

  it("rejects a non-custom source with 400 before storing anything", async () => {
    getSourceMock.mockResolvedValue(sourceRow(SRC_A, "sharepoint"));
    const store = fakeObjectStore();
    const res = await upload(SCOPED_A_TOKEN, SRC_A, store);
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("VALIDATION_ERROR");
    expect(store.put).not.toHaveBeenCalled();
  });

  it("returns STORAGE_NOT_CONFIGURED when no object store is configured", async () => {
    getSourceMock.mockResolvedValue(sourceRow(SRC_A, "custom"));
    const res = await upload(SCOPED_A_TOKEN, SRC_A, null);
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe("STORAGE_NOT_CONFIGURED");
  });

  // Combined faults pin the check ORDER: target checks (scope, existence,
  // kind, storage) all run before the file is read or validated.
  describe("target checks run before the file is read", () => {
    const exe = () => multipart("run.exe", "application/x-msdownload", "MZ");

    it("a denied source with a bad file is 404, not 400", async () => {
      const res = await upload(SCOPED_A_TOKEN, SRC_B, fakeObjectStore(), exe());
      expect(res.statusCode).toBe(404);
    });

    it("an unknown source with no object store is 404, not 503", async () => {
      getSourceMock.mockResolvedValue(undefined);
      const res = await upload(ADMIN_TOKEN, SRC_B, null);
      expect(res.statusCode).toBe(404);
    });

    it("a non-custom source with a bad file reports the source kind", async () => {
      getSourceMock.mockResolvedValue(sourceRow(SRC_A, "sharepoint"));
      const res = await upload(SCOPED_A_TOKEN, SRC_A, fakeObjectStore(), exe());
      expect(res.statusCode).toBe(400);
      expect(res.json().error.message).toMatch(/custom/);
    });

    it("no object store with a bad file is 503, not 400", async () => {
      getSourceMock.mockResolvedValue(sourceRow(SRC_A, "custom"));
      const res = await upload(SCOPED_A_TOKEN, SRC_A, null, exe());
      expect(res.statusCode).toBe(503);
    });
  });

  it("rejects a multipart body with no file part with 400", async () => {
    getSourceMock.mockResolvedValue(sourceRow(SRC_A, "custom"));
    const store = fakeObjectStore();
    const payload =
      `--${BOUNDARY}\r\n` +
      `Content-Disposition: form-data; name="note"\r\n\r\n` +
      `just text\r\n` +
      `--${BOUNDARY}--\r\n`;
    const res = await upload(SCOPED_A_TOKEN, SRC_A, store, {
      payload,
      headers: {
        "content-type": `multipart/form-data; boundary=${BOUNDARY}`,
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("VALIDATION_ERROR");
    expect(store.put).not.toHaveBeenCalled();
  });

  it("rejects an unsupported file type with 400", async () => {
    getSourceMock.mockResolvedValue(sourceRow(SRC_A, "custom"));
    const store = fakeObjectStore();
    const res = await upload(
      SCOPED_A_TOKEN,
      SRC_A,
      store,
      multipart("run.exe", "application/x-msdownload", "MZ"),
    );
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("VALIDATION_ERROR");
    expect(store.put).not.toHaveBeenCalled();
  });

  it("rejects an empty file with 400", async () => {
    getSourceMock.mockResolvedValue(sourceRow(SRC_A, "custom"));
    const store = fakeObjectStore();
    const res = await upload(
      SCOPED_A_TOKEN,
      SRC_A,
      store,
      multipart("empty.txt", "text/plain", ""),
    );
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("VALIDATION_ERROR");
    expect(res.json().error.message).toMatch(/empty/);
    expect(store.put).not.toHaveBeenCalled();
  });

  it("stages and enqueues for an admin token (202)", async () => {
    getSourceMock.mockResolvedValue(sourceRow(SRC_B, "custom"));
    createIngestionJobMock.mockResolvedValue({ id: "ing-2" });
    enqueueSyncMock.mockResolvedValue("job-2");
    const store = fakeObjectStore();
    const res = await upload(ADMIN_TOKEN, SRC_B, store);
    expect(res.statusCode).toBe(202);
    expect(store.put).toHaveBeenCalledWith(
      `uploads/${SRC_B}/${res.json().documentId}`,
      expect.any(Buffer),
      "text/plain",
    );
    expect(createPendingUploadMock).toHaveBeenCalledTimes(1);
  });

  it("returns 409 when a sync is already running, after staging the file", async () => {
    const { SyncAlreadyRunningError } = await import("@rag/ingestion");
    getSourceMock.mockResolvedValue(sourceRow(SRC_A, "custom"));
    createIngestionJobMock.mockResolvedValue({ id: "ing-3" });
    enqueueSyncMock.mockRejectedValue(new SyncAlreadyRunningError(SRC_A));
    const store = fakeObjectStore();
    const res = await upload(SCOPED_A_TOKEN, SRC_A, store);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("SYNC_ALREADY_RUNNING");
    expect(store.put).toHaveBeenCalledTimes(1);
    expect(createPendingUploadMock).toHaveBeenCalledTimes(1);
  });

  it("stores the original, then records the pending row, then enqueues the sync (202)", async () => {
    getSourceMock.mockResolvedValue(sourceRow(SRC_A, "custom"));
    createPendingUploadMock.mockImplementation(async () => {
      calls.push("createPendingUpload");
    });
    createIngestionJobMock.mockImplementation(async () => {
      calls.push("createIngestionJob");
      return { id: "ing-1" };
    });
    enqueueSyncMock.mockImplementation(async () => {
      calls.push("enqueueSync");
      return "job-1";
    });
    const store = fakeObjectStore();

    const res = await upload(SCOPED_A_TOKEN, SRC_A, store);

    expect(res.statusCode).toBe(202);
    const body = res.json();
    expect(body).toEqual({
      jobId: "job-1",
      ingestionId: "ing-1",
      mode: "incremental",
      documentId: expect.any(String),
      filename: "notes.txt",
    });
    expect(calls).toEqual([
      "put",
      "createPendingUpload",
      "createIngestionJob",
      "enqueueSync",
    ]);
    expect(store.put).toHaveBeenCalledWith(
      `uploads/${SRC_A}/${body.documentId}`,
      expect.any(Buffer),
      "text/plain",
    );
    expect(createPendingUploadMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        sourceId: SRC_A,
        externalId: body.documentId,
        filename: "notes.txt",
        mimeType: "text/plain",
        sizeBytes: 11,
        storageKey: `uploads/${SRC_A}/${body.documentId}`,
        storageBucket: "test-bucket",
      }),
    );
  });
});
