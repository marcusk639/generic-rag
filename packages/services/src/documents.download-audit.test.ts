import { beforeEach, describe, expect, it, vi } from "vitest";
import { ADMIN_SCOPE, RagError } from "@rag/core";
import { FakeObjectStore } from "@rag/test-fixtures";
import { ADMIN_CALLER, auditDb } from "./ask.test-harness.js";
import type { ServiceDeps } from "./deps.js";
import { getDocumentDownload, getDocumentDownloadLink } from "./documents.js";

/**
 * How a download survives (or does not survive) a failed `audit_log` write,
 * and what a failed document read records. The access-decision cases live in
 * `documents.download.test.ts`.
 */

const { getDocumentMock, isDocumentServableMock } = vi.hoisted(() => ({
  getDocumentMock: vi.fn(),
  isDocumentServableMock: vi.fn(),
}));

vi.mock("@rag/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rag/db")>()),
  getDocument: getDocumentMock,
  isDocumentServable: isDocumentServableMock,
  isDocumentReadableBy: async () => true,
}));

const DOC_ID = "3f2b8c1e-9a4d-4e6b-8c2f-1a2b3c4d5e6f";
const SOURCE_ID = "src-1";
const KEY = "sources/src-1/abc";
const ROW = {
  id: DOC_ID,
  sourceId: SOURCE_ID,
  title: "Report.pdf",
  mimeType: "application/pdf",
  storageKey: KEY,
  originalSizeBytes: 10,
  metadata: {},
};

/** Text a Postgres/drizzle error carries: row values and the server's detail. */
const DRIVER_TEXT = "secret-question-text";

function pgError() {
  return Object.assign(
    new Error(`Failed query: insert into "audit_log" params: ${DRIVER_TEXT}`),
    {
      code: "57P01",
      detail: `Key (question_text)=(${DRIVER_TEXT}) already exists.`,
      params: [DRIVER_TEXT],
    },
  );
}

const FAILING_DB = {
  insert: () => ({
    values: async () => {
      throw pgError();
    },
  }),
} as unknown as ServiceDeps["db"];

beforeEach(() => {
  vi.clearAllMocks();
  getDocumentMock.mockResolvedValue(ROW);
  isDocumentServableMock.mockResolvedValue(true);
});

function setup(db?: ServiceDeps["db"]) {
  const audit = auditDb();
  const store = new FakeObjectStore(new Map([[KEY, Buffer.from("x")]]));
  const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn() };
  const deps = {
    db: db ?? audit.db,
    objectStore: store,
    signedUrlTtlSeconds: 300,
    logger,
  } as unknown as ServiceDeps;
  return { deps, rows: audit.rows, logger, store };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

/** Everything reachable from a value, Error messages, stacks and causes included. */
function deepText(value: unknown, seen = new Set<unknown>()): string {
  if (value === null || typeof value !== "object") return String(value);
  if (seen.has(value)) return "";
  seen.add(value);
  const parts: string[] = [];
  if (value instanceof Error) {
    parts.push(value.name, value.message, value.stack ?? "");
    parts.push(deepText((value as { cause?: unknown }).cause, seen));
  }
  for (const [k, v] of Object.entries(value)) parts.push(k, deepText(v, seen));
  return parts.join("\n");
}

describe("getDocumentDownloadLink fails closed on a lost audit row", () => {
  it("writes the ok row before the URL is returned", async () => {
    // An insert that completes only after a macrotask, as a real one does.
    const rows: unknown[] = [];
    const slowDb = {
      insert: () => ({
        values: async (row: unknown) => {
          await settle();
          rows.push(row);
        },
      }),
    } as unknown as ServiceDeps["db"];
    const { deps } = setup(slowDb);
    await getDocumentDownloadLink(deps, DOC_ID, ADMIN_SCOPE, ADMIN_CALLER);
    // No settle(): the row must already be there when the link is handed out.
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      endpoint: "download_link",
      outcome: "ok",
    });
  });

  it("refuses the link with a generic internal error and no driver text", async () => {
    const { deps, logger, store } = setup(FAILING_DB);
    const sign = vi.spyOn(store, "createSignedReadUrl");

    const err = await getDocumentDownloadLink(
      deps,
      DOC_ID,
      ADMIN_SCOPE,
      ADMIN_CALLER,
    ).catch((e: unknown) => e);
    await settle();

    expect(err).toBeInstanceOf(Error);
    // No new error code: not a RagError, so both transports answer
    // INTERNAL_ERROR / 500 with their generic text.
    expect(err).not.toBeInstanceOf(RagError);
    expect(deepText(err)).not.toContain(DRIVER_TEXT);
    expect(deepText(err)).not.toContain("audit_log");
    const { url } = (await sign.mock.results[0]!.value) as { url: string };
    expect(deepText(err)).not.toContain(url);

    expect(logger.error).toHaveBeenCalledWith(
      {
        endpoint: "download_link",
        outcome: "ok",
        channel: "api",
        errorCode: null,
        documentId: DOC_ID,
        code: "57P01",
        table: undefined,
        column: undefined,
        constraint: undefined,
      },
      "audit log failed",
    );
    const logged = deepText([
      logger.error.mock.calls,
      logger.warn.mock.calls,
      logger.info.mock.calls,
    ]);
    expect(logged).not.toContain(DRIVER_TEXT);
    expect(logged).not.toContain(url);
  });

  it("refuses the link when the row cannot even be built", async () => {
    const { deps, logger } = setup();
    // A principal whose sources cannot be computed makes the row build throw.
    const caller = {
      channel: "api",
      principal: {
        kind: "scoped",
        get allowedSourceIds(): string[] {
          throw new Error(DRIVER_TEXT);
        },
      },
    } as unknown as typeof ADMIN_CALLER;

    const err = await getDocumentDownloadLink(
      deps,
      DOC_ID,
      ADMIN_SCOPE,
      caller,
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect(deepText(err)).not.toContain(DRIVER_TEXT);
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({
        endpoint: "download_link",
        documentId: DOC_ID,
      }),
      "audit row could not be built",
    );
    expect(deepText(logger.error.mock.calls)).not.toContain(DRIVER_TEXT);
  });
});

describe("getDocumentDownload stays fail-open on a lost audit row", () => {
  it("serves the file and logs the lost row with the document id, no driver text", async () => {
    const { deps, logger } = setup(FAILING_DB);

    const dl = await getDocumentDownload(
      deps,
      DOC_ID,
      ADMIN_SCOPE,
      ADMIN_CALLER,
    );
    await settle();

    expect(dl.filename).toBe("Report.pdf");
    dl.body.destroy();
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({
        endpoint: "download",
        outcome: "ok",
        documentId: DOC_ID,
        code: "57P01",
      }),
      "audit log failed",
    );
    expect(deepText(logger.error.mock.calls)).not.toContain(DRIVER_TEXT);
  });

  it("logs no document id when the id is not a UUID", async () => {
    const { deps, logger } = setup(FAILING_DB);
    await getDocumentDownload(deps, "not a uuid", ADMIN_SCOPE, ADMIN_CALLER);
    await settle();
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error.mock.calls[0]![0]).not.toHaveProperty("documentId");
  });
});

describe("a failed document read", () => {
  it.each([
    ["getDocumentDownload", "download", getDocumentDownload],
    ["getDocumentDownloadLink", "download_link", getDocumentDownloadLink],
  ] as const)(
    "%s propagates the driver error and audits INTERNAL_ERROR without its text",
    async (_name, endpoint, fetch) => {
      const failure = pgError();
      getDocumentMock.mockRejectedValue(failure);
      const { deps, rows, logger } = setup();

      const err = await fetch(deps, DOC_ID, ADMIN_SCOPE, ADMIN_CALLER).catch(
        (e: unknown) => e,
      );
      await settle();

      expect(err).toBe(failure);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        endpoint,
        outcome: "error",
        errorCode: "INTERNAL_ERROR",
        sourceIds: [],
        docIds: [DOC_ID],
        retrievedCount: 0,
      });
      expect(deepText(rows)).not.toContain(DRIVER_TEXT);
      expect(deepText(logger.error.mock.calls)).not.toContain(DRIVER_TEXT);
    },
  );
});
