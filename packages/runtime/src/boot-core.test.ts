import { afterEach, describe, expect, it, vi } from "vitest";
import pino from "pino";
import { loadConfig, type Config } from "@rag/core";

/**
 * `bootCore`: the boot invariants every app (api/mcp/worker) relies on. The
 * DB, queue and embedder are stubbed, as in `build-core-deps.test.ts`; the
 * index assert is stubbed so the order and the close-on-failure are observable.
 */
const spies = vi.hoisted(() => ({
  stop: vi.fn(async () => {}),
  closeDb: vi.fn(async () => {}),
  createEmbeddingProvider: vi.fn(),
  assertRequiredIndexes: vi.fn(async (_runner: unknown) => {}),
  createIndexExistenceRunner: vi.fn((_db: unknown) => ({ runner: true })),
  assertPgvectorSupportsIterativeScan: vi.fn(
    async (_read: unknown, _mode: unknown) => {},
  ),
  createPgvectorVersionReader: vi.fn((_db: unknown) => "version-reader"),
}));
const db = vi.hoisted(() => ({ handle: { db: true } }));
const createDb = vi.hoisted(() =>
  vi.fn((_url: string, _opts?: unknown) => ({
    db: db.handle,
    close: spies.closeDb,
  })),
);
const createQueue = vi.hoisted(() =>
  vi.fn(async (_opts: unknown) => ({ stop: spies.stop })),
);

vi.mock("@rag/rag", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@rag/rag")>();
  spies.createEmbeddingProvider.mockImplementation(() => ({
    name: "fake",
    model: "fake",
    dimensions: 768,
    embed: async () => [],
    embedBatch: async () => [],
  }));
  return {
    ...actual,
    createEmbeddingProvider: spies.createEmbeddingProvider,
  };
});

vi.mock("@rag/ingestion", () => ({ createQueue }));

vi.mock("@rag/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@rag/db")>();
  return {
    ...actual,
    createDb,
    assertRequiredIndexes: spies.assertRequiredIndexes,
    createIndexExistenceRunner: spies.createIndexExistenceRunner,
    assertPgvectorSupportsIterativeScan:
      spies.assertPgvectorSupportsIterativeScan,
    createPgvectorVersionReader: spies.createPgvectorVersionReader,
  };
});

const { bootCore } = await import("./index.js");

const logger = pino({ level: "silent" });

function config(env: Record<string, string> = {}): Config {
  return loadConfig({
    DATABASE_URL: "postgres://u:p@localhost:5432/db",
    EMBEDDING_PROVIDER: "gemini",
    API_TOKENS: "tok1",
    GEMINI_API_KEY: "k",
    ...env,
  } as NodeJS.ProcessEnv);
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("bootCore", () => {
  it("refuses a dimension mismatch before opening any pool", async () => {
    await expect(
      bootCore(config({ EMBEDDING_DIMENSIONS: "1536" }), logger),
    ).rejects.toThrow(/1536/);
    expect(createDb).not.toHaveBeenCalled();
    expect(createQueue).not.toHaveBeenCalled();
  });

  it("closes the graph and rethrows when the index assert fails", async () => {
    const missing = new Error("required index chunks_embedding_hnsw missing");
    spies.assertRequiredIndexes.mockRejectedValueOnce(missing);
    await expect(bootCore(config(), logger)).rejects.toBe(missing);
    expect(spies.stop).toHaveBeenCalledTimes(1);
    expect(spies.closeDb).toHaveBeenCalledTimes(1);
  });

  it("rethrows the assert error even when closing the graph fails", async () => {
    const missing = new Error("required index chunks_tsv_idx missing");
    spies.assertRequiredIndexes.mockRejectedValueOnce(missing);
    spies.stop.mockRejectedValueOnce(new Error("pg-boss stop failed"));
    await expect(bootCore(config(), logger)).rejects.toBe(missing);
    expect(spies.closeDb).toHaveBeenCalledTimes(1);
  });

  it("gives up on a hung close and still rethrows the assert error", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const missing = new Error("required index chunks_embedding_hnsw missing");
      spies.assertRequiredIndexes.mockRejectedValueOnce(missing);
      // A half-open DB link: the pool never finishes ending.
      spies.closeDb.mockImplementationOnce(() => new Promise<void>(() => {}));
      const booting = bootCore(config(), logger);
      const settled = booting.then(
        () => "resolved",
        (err: unknown) => err,
      );
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await settled).toBe(missing);
    } finally {
      vi.useRealTimers();
    }
  });

  it("checks pgvector supports the configured iterative scan over the graph's db", async () => {
    await bootCore(config({ HNSW_ITERATIVE_SCAN: "relaxed_order" }), logger);
    expect(spies.createPgvectorVersionReader).toHaveBeenCalledWith(db.handle);
    expect(spies.assertPgvectorSupportsIterativeScan).toHaveBeenCalledWith(
      "version-reader",
      "relaxed_order",
    );
  });

  it("closes the graph and rethrows when pgvector is too old for the iterative scan", async () => {
    const old = new Error("pgvector 0.7.4 has no hnsw.iterative_scan");
    spies.assertPgvectorSupportsIterativeScan.mockRejectedValueOnce(old);
    await expect(bootCore(config(), logger)).rejects.toBe(old);
    expect(spies.stop).toHaveBeenCalledTimes(1);
    expect(spies.closeDb).toHaveBeenCalledTimes(1);
  });

  it("asserts the indexes over the graph's db and returns the shared graph", async () => {
    const cfg = config();
    const deps = await bootCore(cfg, logger);
    expect(spies.createIndexExistenceRunner).toHaveBeenCalledWith(db.handle);
    expect(spies.assertRequiredIndexes).toHaveBeenCalledWith({ runner: true });
    expect(deps.db).toBe(db.handle);
    expect(deps.config).toBe(cfg);
    expect(deps.logger).toBe(logger);
    // One allow-list for the whole graph: the instance apps receive is the one
    // the embedder was built with, not a second `EgressPolicy.fromEnv()`.
    const embedderOpts = spies.createEmbeddingProvider.mock.calls[0]?.[1] as {
      egressPolicy: unknown;
    };
    expect(deps.egressPolicy).toBe(embedderOpts.egressPolicy);
    expect(spies.stop).not.toHaveBeenCalled();
  });
});

describe("bootCore managed-identity token probe", () => {
  const AZURE = {
    AZURE_OPENAI_ENDPOINT: "https://example-tenant.openai.azure.com",
    AZURE_OPENAI_EMBEDDING_DEPLOYMENT: "emb-large",
    AZURE_OPENAI_API_VERSION: "2024-10-21",
    AZURE_OPENAI_REGION: "eastus2",
    AZURE_OPENAI_DEPLOYMENT_TYPE: "standard",
  };
  const MI_EMBEDDINGS = {
    ...AZURE,
    EMBEDDING_PROVIDER: "azure-openai",
    AZURE_OPENAI_AUTH: "managed-identity",
  };

  /** A token source double: records the client ids it was built for. */
  function source(getToken: () => Promise<string>) {
    const clientIds: (string | undefined)[] = [];
    const tokenSource = vi.fn((clientId: string | undefined) => {
      clientIds.push(clientId);
      return getToken;
    });
    return { tokenSource, clientIds };
  }

  it("gets one token before serving when embeddings use managed identity", async () => {
    const getToken = vi.fn(async () => "tok");
    const { tokenSource, clientIds } = source(getToken);
    await bootCore(
      config({ ...MI_EMBEDDINGS, AZURE_CLIENT_ID: "abc" }),
      logger,
      {
        managedIdentityTokenSource: tokenSource,
      },
    );
    expect(getToken).toHaveBeenCalledTimes(1);
    expect(clientIds).toEqual(["abc"]);
  });

  it("probes with the US Government Cognitive Services scope when AZURE_CLOUD=usgovernment", async () => {
    const scopes: string[] = [];
    const tokenSource = vi.fn(
      (_clientId: string | undefined, scope: string) => {
        scopes.push(scope);
        return async () => "tok";
      },
    );
    await bootCore(
      config({
        ...MI_EMBEDDINGS,
        AZURE_OPENAI_ENDPOINT: "https://example-tenant.openai.azure.us",
        AZURE_CLOUD: "usgovernment",
      }),
      logger,
      { managedIdentityTokenSource: tokenSource },
    );
    expect(scopes).toEqual(["https://cognitiveservices.azure.us/.default"]);
  });

  it("probes for azure-openai generation under managed identity alone", async () => {
    const getToken = vi.fn(async () => "tok");
    const { tokenSource, clientIds } = source(getToken);
    await bootCore(
      config({
        AZURE_OPENAI_ENDPOINT: AZURE.AZURE_OPENAI_ENDPOINT,
        AZURE_OPENAI_API_VERSION: AZURE.AZURE_OPENAI_API_VERSION,
        AZURE_OPENAI_AUTH: "managed-identity",
        GENERATION_PROVIDER: "azure-openai",
      }),
      logger,
      { managedIdentityTokenSource: tokenSource },
    );
    expect(getToken).toHaveBeenCalledTimes(1);
    expect(clientIds).toEqual([undefined]);
  });

  it("fails closed before opening any pool, naming AZURE_CLIENT_ID but not the inner error", async () => {
    const { tokenSource } = source(() =>
      Promise.reject(new Error("identity endpoint down at 169.254.169.254")),
    );
    const err = await bootCore(config(MI_EMBEDDINGS), logger, {
      managedIdentityTokenSource: tokenSource,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    const message = (err as Error).message;
    expect(message).toContain("AZURE_CLIENT_ID");
    expect(message).toContain("assigned to this workload");
    // Entra issues the token whether or not the identity holds the role (RBAC
    // is checked only when the token is used), so the probe can't detect a
    // missing role and must not send operators looking for one.
    expect(message).not.toContain("Cognitive Services OpenAI User");
    expect(message).not.toContain("identity endpoint down");
    expect(message).not.toContain("169.254.169.254");
    expect(createDb).not.toHaveBeenCalled();
    expect(createQueue).not.toHaveBeenCalled();
  });

  it("fails closed on an empty token", async () => {
    const { tokenSource } = source(async () => "");
    await expect(
      bootCore(config(MI_EMBEDDINGS), logger, {
        managedIdentityTokenSource: tokenSource,
      }),
    ).rejects.toThrow(/AZURE_CLIENT_ID/);
  });

  it("does not probe in api-key mode or without azure-openai", async () => {
    const { tokenSource } = source(async () => "tok");
    await bootCore(
      config({
        ...AZURE,
        EMBEDDING_PROVIDER: "azure-openai",
        AZURE_OPENAI_API_KEY: "k",
        GENERATION_PROVIDER: "azure-openai",
      }),
      logger,
      { managedIdentityTokenSource: tokenSource },
    );
    // AZURE_OPENAI_AUTH=managed-identity with neither provider on Azure.
    await bootCore(config({ AZURE_OPENAI_AUTH: "managed-identity" }), logger, {
      managedIdentityTokenSource: tokenSource,
    });
    expect(tokenSource).not.toHaveBeenCalled();
  });
});
