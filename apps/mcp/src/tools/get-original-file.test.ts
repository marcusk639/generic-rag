import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  ObjectStoreError,
  type AuthorizationScope,
  type ObjectStore,
  type ObjectStoreGetResult,
  type SignedReadUrl,
  type SignedReadUrlOptions,
} from "@rag/core";
import type { AuditCaller } from "@rag/services";
import type { CoreDeps } from "@rag/runtime";

// Only the DB reads and the audit insert are faked: the REAL `@rag/services`
// runs underneath, so the access decision, the size check and the link TTL
// clamp exercised here are the ones production makes.
const { getDocumentMock, isDocumentServableMock, logAskEventMock } = vi.hoisted(
  () => ({
    getDocumentMock: vi.fn(),
    isDocumentServableMock: vi.fn(),
    logAskEventMock: vi.fn(),
  }),
);

vi.mock("@rag/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rag/db")>()),
  getDocument: getDocumentMock,
  isDocumentServable: isDocumentServableMock,
  isDocumentReadableBy: async () => true,
  logAskEvent: logAskEventMock,
}));

import { registerGetOriginalFile } from "./get-original-file.js";

const SRC_A = "11111111-1111-1111-1111-111111111111";
const SRC_B = "33333333-3333-3333-3333-333333333333";
const DOC = "22222222-2222-2222-2222-222222222222";
const TITLE = "Quarterly board report.pdf";
const KEY = `sources/${SRC_A}/${DOC}-storage-key`;
const BYTES = Buffer.from("%PDF-1.7 original bytes");
const SIGNED_URL = `https://acct.blob.example/${KEY}?sig=BEARER-SECRET`;
const EXPIRES_AT = new Date("2026-12-13T12:05:00.000Z");
/** Provider text: names an account and a request id. Must never leave. */
const PROVIDER_TEXT = "AccountName=acme-prod RequestId=req-7f3a";

const SCOPED_A: AuthorizationScope = {
  enforcedSourceIds: [SRC_A],
  aclPrincipals: [],
};
const SCOPED_B: AuthorizationScope = {
  enforcedSourceIds: [SRC_B],
  aclPrincipals: [],
};
const CALLER: AuditCaller = {
  principal: { kind: "scoped", allowedSourceIds: [SRC_A], actor: "bot-1" },
  channel: "mcp",
};

const ROW = {
  id: DOC,
  sourceId: SRC_A,
  title: TITLE,
  mimeType: "application/pdf",
  storageKey: KEY,
  originalSizeBytes: BYTES.length as number | null,
  metadata: {} as Record<string, unknown>,
};

/** An object store that records what reached it. */
class TestStore implements ObjectStore {
  readonly location = "fake://test";
  readonly signCalls: SignedReadUrlOptions[] = [];
  constructor(
    private readonly open: () => ObjectStoreGetResult = () => ({
      body: Readable.from([BYTES]),
      contentType: "application/pdf",
      contentLength: BYTES.length,
    }),
  ) {}
  async put(): Promise<void> {}
  async delete(): Promise<void> {}
  async get(): Promise<ObjectStoreGetResult> {
    return this.open();
  }
  async createSignedReadUrl(
    _key: string,
    opts: SignedReadUrlOptions,
  ): Promise<SignedReadUrl> {
    this.signCalls.push(opts);
    return { url: SIGNED_URL, expiresAt: EXPIRES_AT };
  }
}

/**
 * A stream of `total` bytes served one `chunk`-byte piece per `_read`, with no
 * read-ahead buffer, that reports how much it served and whether it was
 * destroyed.
 */
function endlessStream(chunk: number, total: number) {
  const stats = { served: 0, destroyed: false };
  const body = new Readable({
    highWaterMark: 0,
    read() {
      if (stats.served >= total) {
        this.push(null);
        return;
      }
      stats.served += chunk;
      this.push(Buffer.alloc(chunk, 0x41));
    },
    destroy(err, cb) {
      stats.destroyed = true;
      cb(err);
    },
  });
  return { body, stats };
}

type Logger = {
  info: ReturnType<typeof vi.fn>;
  warn: ReturnType<typeof vi.fn>;
  error: ReturnType<typeof vi.fn>;
};

function makeDeps(
  opts: {
    store?: ObjectStore | null;
    ttl?: number | null;
    maxBytes?: number;
  } = {},
) {
  const logger: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const deps = {
    db: {},
    logger,
    objectStore: opts.store === undefined ? new TestStore() : opts.store,
    signedUrlTtlSeconds: "ttl" in opts ? opts.ttl : 300,
    neverAllowLabels: [],
    config: { mcp: { maxOriginalBytes: opts.maxBytes ?? 1024 } },
  } as unknown as CoreDeps;
  return { deps, logger };
}

type Content =
  | { type: "text"; text: string }
  | {
      type: "resource";
      resource: { uri: string; mimeType?: string; blob?: string };
    };
type ToolResult = {
  isError?: boolean;
  content: Content[];
  structuredContent?: Record<string, unknown> & {
    error?: { code: string; message: string };
  };
};

let client: Client | null = null;

async function call(
  deps: CoreDeps,
  args: Record<string, unknown>,
  scope: AuthorizationScope = SCOPED_A,
): Promise<ToolResult> {
  const server = new McpServer({ name: "original-test", version: "0.0.0" });
  registerGetOriginalFile(server, deps, scope, CALLER);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  client = new Client({ name: "original-test-client", version: "0.0.0" });
  await client.connect(clientSide);
  return (await client.callTool({
    name: "get_original_file",
    arguments: args,
  })) as ToolResult;
}

const texts = (r: ToolResult) =>
  r.content.flatMap((c) => (c.type === "text" ? [c.text] : []));

beforeEach(() => {
  vi.clearAllMocks();
  getDocumentMock.mockResolvedValue({ ...ROW });
  isDocumentServableMock.mockResolvedValue(true);
  logAskEventMock.mockResolvedValue(undefined);
});

afterEach(async () => {
  await client?.close();
  client = null;
});

describe("get_original_file — inline delivery", () => {
  it("returns the bytes as an embedded resource plus a describing text item", async () => {
    const { deps } = makeDeps();
    const result = await call(deps, { documentId: DOC });

    expect(result.isError).toBeFalsy();
    const resources = result.content.filter((c) => c.type === "resource");
    expect(resources).toHaveLength(1);
    const { resource } = resources[0] as Extract<Content, { type: "resource" }>;
    expect(resource.uri).toBe(`documents://${DOC}/original`);
    expect(resource.mimeType).toBe("application/pdf");
    expect(Buffer.from(resource.blob!, "base64").equals(BYTES)).toBe(true);

    const text = texts(result);
    expect(text).toHaveLength(1);
    expect(text[0]).toContain(TITLE);
    expect(text[0]).toContain("application/pdf");
    expect(text[0]).toContain(String(BYTES.length));

    expect(result.structuredContent).toEqual({
      documentId: DOC,
      filename: TITLE,
      mimeType: "application/pdf",
      sizeBytes: BYTES.length,
    });
  });

  it("writes exactly one `download` audit row (the service's, not the tool's)", async () => {
    const { deps } = makeDeps();
    await call(deps, { documentId: DOC });
    expect(logAskEventMock).toHaveBeenCalledTimes(1);
    expect(logAskEventMock.mock.calls[0]![1]).toMatchObject({
      endpoint: "download",
      outcome: "ok",
      channel: "mcp",
    });
  });

  it("logs one info line with id, principal, delivery and size, and no title, key or URL", async () => {
    const { deps, logger } = makeDeps();
    await call(deps, { documentId: DOC });

    const lines = logger.info.mock.calls.filter(
      ([fields]) => (fields as { tool?: string }).tool === "get_original_file",
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]![0]).toMatchObject({
      documentId: DOC,
      principalId: "bot-1",
      delivery: "inline",
      sizeBytes: BYTES.length,
    });
    const logged = JSON.stringify([
      logger.info.mock.calls,
      logger.warn.mock.calls,
      logger.error.mock.calls,
    ]);
    for (const secret of [TITLE, KEY, SIGNED_URL]) {
      expect(logged).not.toContain(secret);
    }
  });
});

describe("get_original_file — link delivery", () => {
  it("puts the URL in structuredContent only, never in a text item", async () => {
    const { deps } = makeDeps();
    const result = await call(deps, { documentId: DOC, delivery: "link" });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({
      documentId: DOC,
      filename: TITLE,
      mimeType: "application/pdf",
      sizeBytes: BYTES.length,
      url: SIGNED_URL,
      expiresAt: EXPIRES_AT.toISOString(),
    });
    expect(result.content.every((c) => c.type === "text")).toBe(true);
    const text = texts(result);
    expect(text.length).toBeGreaterThan(0);
    for (const t of text) {
      expect(t).not.toContain(SIGNED_URL);
      expect(t).not.toContain("BEARER-SECRET");
    }
    expect(text.join(" ")).toContain(TITLE);
    expect(text.join(" ")).toContain(EXPIRES_AT.toISOString());
  });

  it("passes expiresInSeconds through to the store", async () => {
    const store = new TestStore();
    const { deps } = makeDeps({ store });
    await call(deps, {
      documentId: DOC,
      delivery: "link",
      expiresInSeconds: 60,
    });
    expect(store.signCalls).toHaveLength(1);
    expect(store.signCalls[0]!.expiresInSeconds).toBe(60);
  });

  it("writes one `download_link` audit row and never logs the URL", async () => {
    const { deps, logger } = makeDeps();
    await call(deps, { documentId: DOC, delivery: "link" });

    expect(logAskEventMock).toHaveBeenCalledTimes(1);
    expect(logAskEventMock.mock.calls[0]![1]).toMatchObject({
      endpoint: "download_link",
      outcome: "ok",
    });
    expect(JSON.stringify(logAskEventMock.mock.calls)).not.toContain(
      SIGNED_URL,
    );
    const lines = logger.info.mock.calls.filter(
      ([fields]) => (fields as { tool?: string }).tool === "get_original_file",
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]![0]).toMatchObject({
      documentId: DOC,
      principalId: "bot-1",
      delivery: "link",
      sizeBytes: BYTES.length,
    });
    const logged = JSON.stringify([
      logger.info.mock.calls,
      logger.warn.mock.calls,
      logger.error.mock.calls,
    ]);
    for (const secret of [TITLE, KEY, SIGNED_URL, "BEARER-SECRET"]) {
      expect(logged).not.toContain(secret);
    }
  });

  it("returns the fixed SIGNED_URL_UNAVAILABLE text when links are disabled", async () => {
    const { deps } = makeDeps({ ttl: null });
    const result = await call(deps, { documentId: DOC, delivery: "link" });
    expect(result.isError).toBe(true);
    expect(result.structuredContent?.error?.code).toBe(
      "SIGNED_URL_UNAVAILABLE",
    );
    expect(texts(result)).toEqual([
      "signed download links are not enabled for this deployment",
    ]);
  });
});

describe("get_original_file — refusals are indistinguishable", () => {
  type Arrange = () => { deps: CoreDeps; scope: AuthorizationScope };
  const cases: Array<[string, Arrange]> = [
    ["out of scope", () => ({ deps: makeDeps().deps, scope: SCOPED_B })],
    [
      "missing",
      () => {
        getDocumentMock.mockResolvedValue(undefined);
        return { deps: makeDeps().deps, scope: SCOPED_A };
      },
    ],
    [
      "redacted",
      () => {
        getDocumentMock.mockResolvedValue({
          ...ROW,
          metadata: { redactedIdentifierCount: 2 },
        });
        return { deps: makeDeps().deps, scope: SCOPED_A };
      },
    ],
    [
      "storage disabled",
      () => ({ deps: makeDeps({ store: null }).deps, scope: SCOPED_A }),
    ],
  ];

  for (const delivery of ["inline", "link"] as const) {
    it(`returns one identical not-available result for every refusal (${delivery})`, async () => {
      const seen: ToolResult[] = [];
      for (const [name, arrange] of cases) {
        const { deps, scope } = arrange();
        const result = await call(deps, { documentId: DOC, delivery }, scope);
        expect(result.isError, name).toBe(true);
        expect(result.content, name).toHaveLength(1);
        seen.push(result);
        await client?.close();
        client = null;
      }
      const first = JSON.stringify(seen[0]);
      for (const r of seen) expect(JSON.stringify(r)).toBe(first);
      expect(seen[0]!.structuredContent?.error?.code).toBe("NOT_FOUND");
    });
  }

  it("refuses inline and link with the same text", async () => {
    const { deps } = makeDeps();
    const inline = await call(deps, { documentId: DOC }, SCOPED_B);
    await client?.close();
    const link = await call(
      deps,
      { documentId: DOC, delivery: "link" },
      SCOPED_B,
    );
    expect(texts(link)).toEqual(texts(inline));
  });

  // With links disabled, a refusal must still be the same NOT_FOUND: a
  // SIGNED_URL_UNAVAILABLE here would tell a scoped caller the document exists.
  const linksOff: Array<[string, () => AuthorizationScope]> = [
    ["out of scope", () => SCOPED_B],
    ["missing", () => (getDocumentMock.mockResolvedValue(undefined), SCOPED_A)],
    [
      "withheld by its label",
      () => (isDocumentServableMock.mockResolvedValue(false), SCOPED_A),
    ],
  ];
  it.each(linksOff)(
    "refuses a link for a document %s as NOT_FOUND even with links disabled",
    async (_case, arrange) => {
      const scope = arrange();
      const { deps } = makeDeps({ ttl: null });
      const result = await call(
        deps,
        { documentId: DOC, delivery: "link" },
        scope,
      );
      expect(result.isError).toBe(true);
      expect(result.structuredContent?.error?.code).toBe("NOT_FOUND");
      expect(logAskEventMock).toHaveBeenCalledTimes(1);
      expect(logAskEventMock.mock.calls[0]![1]).toMatchObject({
        endpoint: "download_link",
        outcome: "error",
        errorCode: "NOT_FOUND",
        sourceIds: [],
        channel: "mcp",
      });
    },
  );
});

describe("get_original_file — a link whose audit row is lost", () => {
  it("is withheld: INTERNAL_ERROR, generic text, and the URL appears nowhere", async () => {
    logAskEventMock.mockRejectedValue(
      Object.assign(new Error(`insert failed ${PROVIDER_TEXT}`), {
        code: "57P01",
      }),
    );
    const { deps, logger } = makeDeps();
    const result = await call(deps, { documentId: DOC, delivery: "link" });

    expect(result.isError).toBe(true);
    expect(result.structuredContent?.error).toEqual({
      code: "INTERNAL_ERROR",
      message: "Internal server error",
    });
    const everything = JSON.stringify([
      result,
      logger.info.mock.calls,
      logger.warn.mock.calls,
      logger.error.mock.calls,
    ]);
    expect(everything).not.toContain("BEARER-SECRET");
    expect(everything).not.toContain("acme-prod");
  });
});

describe("get_original_file — inline size cap", () => {
  it("refuses a known size over the cap and points to link delivery when links are enabled", async () => {
    getDocumentMock.mockResolvedValue({ ...ROW, originalSizeBytes: 5000 });
    const { deps } = makeDeps({ maxBytes: 1024 });
    const result = await call(deps, { documentId: DOC });
    expect(result.isError).toBe(true);
    expect(result.structuredContent?.error?.code).toBe("ORIGINAL_TOO_LARGE");
    expect(texts(result)[0]).toContain("1024");
    expect(texts(result)[0]).toContain('delivery: "link"');
  });

  it("does not suggest a link when links are disabled", async () => {
    getDocumentMock.mockResolvedValue({ ...ROW, originalSizeBytes: 5000 });
    const { deps } = makeDeps({ maxBytes: 1024, ttl: null });
    const result = await call(deps, { documentId: DOC });
    expect(result.isError).toBe(true);
    expect(result.structuredContent?.error?.code).toBe("ORIGINAL_TOO_LARGE");
    expect(texts(result)[0]).not.toContain("link");
  });

  it("stops reading an unknown-size stream at the cap and destroys it", async () => {
    const CAP = 100;
    const CHUNK = 16;
    getDocumentMock.mockResolvedValue({ ...ROW, originalSizeBytes: null });
    const { body, stats } = endlessStream(CHUNK, 1_000_000);
    const store = new TestStore(() => ({ body })); // no contentLength
    const { deps } = makeDeps({ store, maxBytes: CAP });

    const result = await call(deps, { documentId: DOC });

    expect(result.isError).toBe(true);
    expect(result.structuredContent?.error?.code).toBe("ORIGINAL_TOO_LARGE");
    expect(texts(result)[0]).toContain('delivery: "link"');
    expect(stats.served).toBeLessThanOrEqual(CAP + CHUNK);
    expect(stats.destroyed).toBe(true);
    // The service opened the object, so its single row says the fetch
    // started (spec §5.6: `ok` once the stream is opened); the tool adds none.
    expect(logAskEventMock).toHaveBeenCalledTimes(1);
    expect(logAskEventMock.mock.calls[0]![1]).toMatchObject({
      endpoint: "download",
      outcome: "ok",
    });
  });

  it("returns an object of exactly the cap", async () => {
    getDocumentMock.mockResolvedValue({ ...ROW, originalSizeBytes: null });
    const { deps } = makeDeps({
      store: new TestStore(() => ({ body: Readable.from([BYTES]) })),
      maxBytes: BYTES.length,
    });
    const result = await call(deps, { documentId: DOC });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent?.sizeBytes).toBe(BYTES.length);
  });

  it("maps a stream that fails mid-read to OBJECT_STORE_ERROR without the provider text", async () => {
    const body = new Readable({
      read() {
        this.destroy(new Error(PROVIDER_TEXT));
      },
    });
    const { deps, logger } = makeDeps({
      store: new TestStore(() => ({ body })),
    });
    const result = await call(deps, { documentId: DOC });

    expect(result.isError).toBe(true);
    expect(result.structuredContent?.error?.code).toBe("OBJECT_STORE_ERROR");
    expect(texts(result)).toEqual(["Internal server error"]);
    const everything = JSON.stringify([
      result,
      logger.info.mock.calls,
      logger.warn.mock.calls,
      logger.error.mock.calls,
    ]);
    expect(everything).not.toContain("acme-prod");
    expect(everything).not.toContain("req-7f3a");
  });

  it("maps a store failure on open to OBJECT_STORE_ERROR without the provider text", async () => {
    const store = new TestStore(() => {
      throw new ObjectStoreError(new Error(PROVIDER_TEXT));
    });
    const { deps, logger } = makeDeps({ store });
    const result = await call(deps, { documentId: DOC });

    expect(result.isError).toBe(true);
    expect(result.structuredContent?.error?.code).toBe("OBJECT_STORE_ERROR");
    expect(texts(result)).toEqual(["Internal server error"]);
    const everything = JSON.stringify([result, logger.error.mock.calls]);
    expect(everything).not.toContain("acme-prod");
  });
});

describe("get_original_file — input validation", () => {
  it.each([0, -5, 1.5])(
    "rejects expiresInSeconds %s before any service runs",
    async (expiresInSeconds) => {
      const { deps } = makeDeps();
      const result = await call(deps, {
        documentId: DOC,
        delivery: "link",
        expiresInSeconds,
      });
      expect(result.isError).toBe(true);
      expect(getDocumentMock).not.toHaveBeenCalled();
      expect(logAskEventMock).not.toHaveBeenCalled();
    },
  );

  it("rejects a non-uuid documentId and an unknown delivery mode", async () => {
    const { deps } = makeDeps();
    expect((await call(deps, { documentId: "nope" })).isError).toBe(true);
    await client?.close();
    expect(
      (await call(deps, { documentId: DOC, delivery: "email" })).isError,
    ).toBe(true);
    expect(getDocumentMock).not.toHaveBeenCalled();
  });
});
