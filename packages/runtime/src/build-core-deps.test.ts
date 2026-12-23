import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import pino from "pino";
import { loadConfig, type Config } from "@rag/core";
import {
  buildHashedDictionaryFile,
  hashEntryVariants,
  keyIdOf,
  parseDictionaryKey,
} from "@rag/term-screen";

/** A hashed-list screen config: strict refuses to boot without one. */
function listScreen(): Config["contentScreen"] {
  const key = createHash("sha256").update("core-deps-test").digest("hex");
  const file = path.join(
    mkdtempSync(path.join(tmpdir(), "rt-deps-")),
    "t.term-list.json",
  );
  writeFileSync(
    file,
    JSON.stringify(
      buildHashedDictionaryFile(
        [{ first: "Avery", last: "Quillfeather" }],
        parseDictionaryKey(key),
      ),
    ),
  );
  return {
    provider: "hashed-list",
    listPath: file,
    listKey: key,
    timeoutMs: 10_000,
    ingestMode: "enforce",
  };
}

/**
 * `buildCoreDeps` wiring, with the DB, queue and providers stubbed: the tests
 * only observe what the shared graph hands each factory.
 */
const rag = vi.hoisted(() => ({
  createEmbeddingProvider: vi.fn(),
  createGenerator: vi.fn(),
  createObjectStore: vi.fn(),
}));
const db = vi.hoisted(() => ({
  closed: 0,
  createDb: vi.fn((_url: string, _opts?: { ssl?: unknown }) => ({
    db: {},
    close: async () => {
      db.closed++;
    },
  })),
  snapshot: { version: "1", lists: [] as unknown[] },
  getProtectedTermCatalogueVersion: vi.fn(async () => db.snapshot.version),
  loadActiveProtectedTerms: vi.fn(async () => db.snapshot),
}));
const ingestion = vi.hoisted(() => ({
  createQueue: vi.fn(async (_opts: { ssl?: unknown }) => ({
    stop: async () => {},
  })),
}));

vi.mock("@rag/rag", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@rag/rag")>();
  rag.createEmbeddingProvider.mockImplementation(() => ({
    name: "fake",
    model: "fake",
    dimensions: 768,
    embed: async () => [],
    embedBatch: async () => [],
  }));
  rag.createGenerator.mockImplementation(() => ({}));
  rag.createObjectStore.mockImplementation(() => null);
  return {
    ...actual,
    createEmbeddingProvider: rag.createEmbeddingProvider,
    createGenerator: rag.createGenerator,
    createObjectStore: rag.createObjectStore,
  };
});

vi.mock("@rag/ingestion", () => ({
  createQueue: ingestion.createQueue,
}));

vi.mock("@rag/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@rag/db")>();
  return {
    ...actual,
    createDb: db.createDb,
    getProtectedTermCatalogueVersion: db.getProtectedTermCatalogueVersion,
    loadActiveProtectedTerms: db.loadActiveProtectedTerms,
  };
});

const { buildCoreDeps } = await import("./index.js");

const logger = pino({ level: "silent" });

function config(env: Record<string, string>): Config {
  return loadConfig({
    DATABASE_URL: "postgres://u:p@localhost:5432/db",
    EMBEDDING_PROVIDER: "gemini",
    API_TOKENS: "tok1",
    GEMINI_API_KEY: "k",
    ...env,
  } as NodeJS.ProcessEnv);
}

afterEach(() => {
  rag.createEmbeddingProvider.mockClear();
  rag.createGenerator.mockClear();
  rag.createObjectStore.mockClear();
  ingestion.createQueue.mockClear();
  db.createDb.mockClear();
  db.closed = 0;
  db.snapshot = { version: "1", lists: [] };
});

describe("buildCoreDeps — protected-terms", () => {
  const KEY = createHash("sha256").update("core-deps-pt").digest("hex");
  const ptEnv = { SCREEN_PROVIDER: "protected-terms", SCREEN_LIST_KEY: KEY };

  it("gives no hasher unless the provider is protected-terms", async () => {
    expect((await buildCoreDeps(config({}), logger)).protectedTermHasher).toBe(
      null,
    );
  });

  it("loads the screen from the database and hands the services a hasher for the same key", async () => {
    const key = parseDictionaryKey(KEY);
    db.snapshot = {
      version: "7",
      lists: [
        {
          id: "l1",
          keyId: keyIdOf(key),
          entries: 1,
          dropped: 0,
          variants: hashEntryVariants(
            [{ entity: "Quorvandel Brightspire" }],
            key,
          ).variants,
        },
      ],
    };
    const deps = await buildCoreDeps(config(ptEnv), logger);
    expect(deps.contentScreen.namesEnabled).toBe(true);
    expect(deps.protectedTermHasher?.keyId).toBe(keyIdOf(key));
    expect(
      (await deps.contentScreen.screen("re Quorvandel Brightspire")).map(
        (h) => h.category,
      ),
    ).toEqual(["protected-term"]);
    expect(db.loadActiveProtectedTerms).toHaveBeenCalled();
  });

  it("closes the pool it opened when the screen refuses to load", async () => {
    const cfg: Config = {
      ...config(ptEnv),
      complianceMode: "strict",
    };
    await expect(buildCoreDeps(cfg, logger)).rejects.toThrow(
      /no active protected-term entries/,
    );
    expect(db.createDb).toHaveBeenCalledTimes(1);
    expect(db.closed).toBe(1);
    expect(ingestion.createQueue).not.toHaveBeenCalled();
  });
});

describe("buildCoreDeps", () => {
  // `resolveAuditContent` fails closed, so a policy dropped here would silently
  // stop retention on a deployment that set AUDIT_LOG_CONTENT=full.
  it("hands the audit content policy to the services", async () => {
    const full = await buildCoreDeps(
      config({ AUDIT_LOG_CONTENT: "full" }),
      logger,
    );
    expect(full.auditLogContent).toBe("full");
    const byDefault = await buildCoreDeps(config({}), logger);
    expect(byDefault.auditLogContent).toBe("none");
  });

  it("records the configured generation model, or null without one", async () => {
    const withModel = await buildCoreDeps(
      config({ GENERATION_PROVIDER: "gemini", GENERATION_MODEL: "gemini-x" }),
      logger,
    );
    expect(withModel.generationModel).toBe("gemini-x");
    const without = await buildCoreDeps(config({}), logger);
    expect(without.generationModel).toBeNull();
  });

  // U4-SSL: DATABASE_SSL used to reach only the app pool; pg-boss connected
  // without it.
  it("hands the DATABASE_SSL option to the queue as well as the app pool", async () => {
    await buildCoreDeps(config({ DATABASE_SSL: "no-verify" }), logger);
    expect(ingestion.createQueue).toHaveBeenCalledTimes(1);
    expect(ingestion.createQueue.mock.calls[0]![0]).toMatchObject({
      ssl: { rejectUnauthorized: false },
    });
    // The app pool gets the very same option object as the queue.
    expect(db.createDb).toHaveBeenCalledTimes(1);
    expect(db.createDb.mock.calls[0]![1]?.ssl).toEqual({
      rejectUnauthorized: false,
    });
    expect(db.createDb.mock.calls[0]![1]?.ssl).toBe(
      ingestion.createQueue.mock.calls[0]![0].ssl,
    );
  });

  it("hands the queue no ssl option when DATABASE_SSL is unset", async () => {
    await buildCoreDeps(config({}), logger);
    expect(ingestion.createQueue.mock.calls[0]![0].ssl).toBeUndefined();
  });

  it("hands the object store factory the one egress policy", async () => {
    const cfg = config({
      OBJECT_STORE_PROVIDER: "s3",
      OBJECT_STORE_BUCKET: "b",
    });
    const deps = await buildCoreDeps(cfg, logger);
    expect(rag.createObjectStore).toHaveBeenCalledTimes(1);
    const [storeCfg, opts] = rag.createObjectStore.mock.calls[0]!;
    expect(storeCfg).toBe(cfg.objectStore);
    expect(opts.egressPolicy).toBe(deps.egressPolicy);
  });

  it("exposes the signed-link TTL only when signed links are enabled", async () => {
    const off = await buildCoreDeps(config({}), logger);
    expect(off.signedUrlTtlSeconds).toBeNull();
    const on = await buildCoreDeps(
      config({
        OBJECT_STORE_PROVIDER: "s3",
        OBJECT_STORE_BUCKET: "b",
        OBJECT_STORE_SIGNED_URLS: "true",
      }),
      logger,
    );
    expect(on.signedUrlTtlSeconds).toBe(300);
  });

  it("opens the pool and the queue with Entra auth when DATABASE_AUTH=entra", async () => {
    await buildCoreDeps(
      config({
        DATABASE_AUTH: "entra",
        AZURE_CLIENT_ID: "core-mi",
        AZURE_CLOUD: "usgovernment",
      }),
      logger,
    );
    const entra = {
      kind: "entra",
      scope: "https://ossrdbms-aad.database.usgovcloudapi.net/.default",
      managedIdentityClientId: "core-mi",
    };
    expect(db.createDb.mock.calls[0]?.[1]).toMatchObject({ auth: entra });
    expect(ingestion.createQueue.mock.calls[0]?.[0]).toMatchObject({
      auth: entra,
    });
  });

  it("hands the embedder, object store and generator factories the deployment's Azure cloud", async () => {
    await buildCoreDeps(
      config({
        AZURE_CLOUD: "usgovernment",
        GENERATION_PROVIDER: "gemini",
        GENERATION_MODEL: "gemini-2.5-flash",
      }),
      logger,
    );
    expect(rag.createEmbeddingProvider.mock.calls[0]![1].azureCloud).toBe(
      "usgovernment",
    );
    expect(rag.createObjectStore.mock.calls[0]![1].azureCloud).toBe(
      "usgovernment",
    );
    expect(rag.createGenerator.mock.calls[0]![0].azureCloud).toBe(
      "usgovernment",
    );
  });

  it("passes the deployment's sensitivePatternSets to the embedding factory", async () => {
    await buildCoreDeps(
      config({ SENSITIVE_PATTERN_SETS: "us-identifiers,us-tax" }),
      logger,
    );
    expect(rag.createEmbeddingProvider).toHaveBeenCalledTimes(1);
    const opts = rag.createEmbeddingProvider.mock.calls[0]![1];
    expect(opts.sensitivePatternSets).toEqual(["us-identifiers", "us-tax"]);
  });

  describe("generation sensitivePolicy", () => {
    const generationEnv = {
      GENERATION_PROVIDER: "gemini",
      GENERATION_MODEL: "gemini-2.5-flash",
      GENERATION_SENSITIVE_POLICY: "warn",
    };

    it("strict forces block on the generator even when warn is configured", async () => {
      // Built directly: loadConfig(strict) would need compliance files.
      const cfg: Config = {
        ...config(generationEnv),
        complianceMode: "strict",
        contentScreen: listScreen(),
      };
      expect(cfg.generation?.sensitivePolicy).toBe("warn");
      await buildCoreDeps(cfg, logger);
      expect(rag.createGenerator).toHaveBeenCalledTimes(1);
      expect(rag.createGenerator.mock.calls[0]![0].sensitivePolicy).toBe(
        "block",
      );
    });

    it("strict without protected-term screening stops before any pool opens", async () => {
      const cfg: Config = {
        ...config(generationEnv),
        complianceMode: "strict",
      };
      await expect(buildCoreDeps(cfg, logger)).rejects.toThrow(
        /requires protected-term screening/,
      );
      expect(db.createDb).not.toHaveBeenCalled();
      expect(ingestion.createQueue).not.toHaveBeenCalled();
    });

    it("outside strict mode the configured warn reaches the generator", async () => {
      await buildCoreDeps(config(generationEnv), logger);
      expect(rag.createGenerator.mock.calls[0]![0].sensitivePolicy).toBe(
        "warn",
      );
    });

    // The generator now reads the top-level copy. Both are parsed from the one
    // env value, so its input is what `config.generation.sensitivePolicy`
    // gave it before.
    it("parses the generation and top-level policies to the same value", () => {
      const envs: Record<string, string>[] = [
        {},
        { GENERATION_SENSITIVE_POLICY: "warn" },
        { GENERATION_SENSITIVE_POLICY: "off" },
        { GENERATION_TRI_POLICY: "warn" },
      ];
      for (const env of envs) {
        const cfg = config({ ...generationEnv, ...env });
        expect(cfg.generation?.sensitivePolicy).toBe(cfg.sensitivePolicy);
      }
    });
  });

  // The services screen search without a generator, so they must hold the
  // same policy, pattern sets and content screen the generator was built with.
  describe("sensitive-data settings on the deps", () => {
    const generationEnv = {
      GENERATION_PROVIDER: "gemini",
      GENERATION_MODEL: "gemini-2.5-flash",
      GENERATION_SENSITIVE_POLICY: "warn",
      SENSITIVE_PATTERN_SETS: "us-identifiers,us-tax",
    };

    it("strict forces block into both the generator and the deps", async () => {
      // Built directly: loadConfig(strict) would need compliance files.
      const cfg: Config = {
        ...config(generationEnv),
        complianceMode: "strict",
        contentScreen: listScreen(),
      };
      expect(cfg.sensitivePolicy).toBe("warn");
      const deps = await buildCoreDeps(cfg, logger);
      expect(deps.sensitivePolicy).toBe("block");
      expect(rag.createGenerator.mock.calls[0]![0].sensitivePolicy).toBe(
        "block",
      );
    });

    it("strict forces block into the deps without a generator", async () => {
      const cfg: Config = {
        ...config({ GENERATION_SENSITIVE_POLICY: "off" }),
        complianceMode: "strict",
        contentScreen: listScreen(),
      };
      expect(cfg.generation).toBeUndefined();
      const deps = await buildCoreDeps(cfg, logger);
      expect(rag.createGenerator).not.toHaveBeenCalled();
      expect(deps.sensitivePolicy).toBe("block");
    });

    it("hands the generator and the deps the same policy, pattern sets and content screen", async () => {
      const cfg = config(generationEnv);
      const deps = await buildCoreDeps(cfg, logger);
      expect(rag.createGenerator).toHaveBeenCalledTimes(1);
      const opts = rag.createGenerator.mock.calls[0]![0];

      expect(deps.sensitivePolicy).toBe("warn");
      expect(opts.sensitivePolicy).toBe(deps.sensitivePolicy);
      expect(deps.sensitivePatternSets).toEqual(["us-identifiers", "us-tax"]);
      expect(opts.sensitivePatternSets).toBe(deps.sensitivePatternSets);
      expect(deps.sensitivePatternSets).toBe(cfg.sensitivePatternSets);
      expect(opts.contentScreen).toBe(deps.contentScreen);
    });

    it("gives a search-only deployment the configured policy and pattern sets", async () => {
      const cfg = config({
        GENERATION_SENSITIVE_POLICY: "warn",
        SENSITIVE_PATTERN_SETS: "us-identifiers,us-tax",
      });
      const deps = await buildCoreDeps(cfg, logger);
      expect(deps.generator).toBeNull();
      expect(deps.sensitivePolicy).toBe("warn");
      expect(deps.sensitivePatternSets).toBe(cfg.sensitivePatternSets);
    });

    it("defaults to block with nothing configured", async () => {
      const deps = await buildCoreDeps(config({}), logger);
      expect(deps.sensitivePolicy).toBe("block");
      expect(deps.sensitivePatternSets).toEqual(["us-identifiers"]);
    });
  });
});

describe("buildCoreDeps — azure-openai generation", () => {
  const azureEnv = {
    EMBEDDING_PROVIDER: "azure-openai",
    AZURE_OPENAI_ENDPOINT: "https://example-tenant.openai.azure.com",
    AZURE_OPENAI_EMBEDDING_DEPLOYMENT: "emb-large",
    AZURE_OPENAI_API_VERSION: "2024-10-21",
    AZURE_OPENAI_REGION: "eastus2",
    AZURE_OPENAI_DEPLOYMENT_TYPE: "standard",
    GENERATION_PROVIDER: "azure-openai",
    GENERATION_MODEL: "gpt-5.4-mini",
  };

  it("builds the generator under managed identity with no key anywhere", async () => {
    await buildCoreDeps(
      config({ ...azureEnv, AZURE_OPENAI_AUTH: "managed-identity" }),
      logger,
    );
    expect(rag.createGenerator).toHaveBeenCalledTimes(1);
    const opts = rag.createGenerator.mock.calls[0]![0];
    expect(opts.provider).toBe("azure-openai");
    expect(opts.apiKey).toBe("");
    expect(opts.azure).toMatchObject({
      endpoint: "https://example-tenant.openai.azure.com",
      deployment: "gpt-5.4-mini",
      auth: "managed-identity",
    });
  });

  it("hands the generator AZURE_OPENAI_API_KEY in api-key mode", async () => {
    await buildCoreDeps(
      config({ ...azureEnv, AZURE_OPENAI_API_KEY: "azure-key" }),
      logger,
    );
    const opts = rag.createGenerator.mock.calls[0]![0];
    expect(opts.apiKey).toBe("azure-key");
    expect(opts.azure.auth).toBe("api-key");
  });

  // The factory enforces the approval record; buildCoreDeps must hand it the
  // mode (or the gate never runs) and a sink for its review-due warnings.
  it("hands the generator the compliance mode and a warning sink", async () => {
    const cfg: Config = {
      ...config({ ...azureEnv, AZURE_OPENAI_AUTH: "managed-identity" }),
      complianceMode: "strict",
      contentScreen: listScreen(),
    };
    const warn = vi.spyOn(logger, "warn");
    await buildCoreDeps(cfg, logger);
    const opts = rag.createGenerator.mock.calls[0]![0];
    expect(opts.complianceMode).toBe("strict");
    opts.warn("review due soon");
    expect(warn).toHaveBeenCalledWith("review due soon");
    warn.mockRestore();
  });

  it("passes complianceMode none outside strict mode", async () => {
    await buildCoreDeps(
      config({ ...azureEnv, AZURE_OPENAI_AUTH: "managed-identity" }),
      logger,
    );
    expect(rag.createGenerator.mock.calls[0]![0].complianceMode).toBe("none");
  });

  it("strict forces block on the azure-openai generator even when warn is configured", async () => {
    // Built directly: loadConfig(strict) would need compliance files.
    const cfg: Config = {
      ...config({
        ...azureEnv,
        AZURE_OPENAI_AUTH: "managed-identity",
        GENERATION_SENSITIVE_POLICY: "warn",
      }),
      complianceMode: "strict",
      contentScreen: listScreen(),
    };
    expect(cfg.generation?.sensitivePolicy).toBe("warn");
    await buildCoreDeps(cfg, logger);
    expect(rag.createGenerator).toHaveBeenCalledTimes(1);
    const opts = rag.createGenerator.mock.calls[0]![0];
    expect(opts.provider).toBe("azure-openai");
    expect(opts.sensitivePolicy).toBe("block");
  });

  it("gemini embeddings with azure-openai generation and no key is a config error, not a disabled generator", () => {
    expect(() =>
      config({
        AZURE_OPENAI_ENDPOINT: azureEnv.AZURE_OPENAI_ENDPOINT,
        AZURE_OPENAI_API_VERSION: azureEnv.AZURE_OPENAI_API_VERSION,
        GENERATION_PROVIDER: "azure-openai",
      }),
    ).toThrow(
      /requires AZURE_OPENAI_API_KEY, or AZURE_OPENAI_AUTH=managed-identity/,
    );
  });
});
