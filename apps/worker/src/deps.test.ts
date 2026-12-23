import { beforeEach, describe, expect, it, vi } from "vitest";
import pino from "pino";
import { EgressPolicy, loadConfig } from "@rag/core";
import type { CoreDeps } from "@rag/runtime";

const mocks = vi.hoisted(() => ({
  loadPack: vi.fn(() => ({ name: "test-pack" })),
  createContentScanner: vi.fn((_cfg: unknown, _opts: unknown) => undefined),
  createConnector: vi.fn(
    (_source: unknown, _env: unknown, _logger: unknown) => ({}),
  ),
}));

vi.mock("@rag/connectors", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@rag/connectors")>();
  return { ...actual, createConnector: mocks.createConnector };
});

vi.mock("@rag/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@rag/core")>();
  return { ...actual, loadPack: mocks.loadPack };
});

vi.mock("@rag/rag", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@rag/rag")>();
  return { ...actual, createContentScanner: mocks.createContentScanner };
});

const { buildWorkerDeps } = await import("./deps.js");

beforeEach(() => {
  mocks.createContentScanner.mockClear();
  mocks.createConnector.mockClear();
});

function core(env: Record<string, string> = {}): CoreDeps {
  const config = loadConfig({
    DATABASE_URL: "postgres://u:p@localhost:5432/db",
    EMBEDDING_PROVIDER: "gemini",
    API_TOKENS: "tok1",
    GEMINI_API_KEY: "k",
    ...env,
  } as NodeJS.ProcessEnv);
  return {
    config,
    logger: pino({ level: "silent" }),
    db: {},
    queue: {},
    embedder: { name: "fake" },
    contentScreen: { namesEnabled: false, screen: async () => [] },
    objectStore: null,
    auditLogSink: { name: "sink" },
    egressPolicy: new EgressPolicy(["ollama.internal"]),
    close: async () => {},
  } as unknown as CoreDeps;
}

describe("buildWorkerDeps — connector cloud profile", () => {
  it("hands Microsoft connectors the Graph endpoints of M365_CLOUD", () => {
    const deps = buildWorkerDeps(
      core({
        M365_CLOUD: "gcchigh",
        MS_TENANT_ID: "t",
        MS_CLIENT_ID: "c",
        MS_CLIENT_SECRET: "s",
      }),
    );
    deps.makeConnector({
      id: "s1",
      kind: "sharepoint",
      config: {},
      labelSource: "none",
    } as never);
    const env = mocks.createConnector.mock.calls[0]?.[1] as {
      microsoft: { endpoints: { graphBaseUrl: string } };
    };
    expect(env.microsoft.endpoints.graphBaseUrl).toBe(
      "https://graph.microsoft.us/v1.0",
    );
  });

  it("hands managed-identity Graph credentials the Government federation audience", () => {
    const deps = buildWorkerDeps(
      core({
        AZURE_CLOUD: "usgovernment",
        M365_CLOUD: "gcchigh",
        MS_TENANT_ID: "t",
        MS_CLIENT_ID: "c",
        MS_AUTH: "managed-identity",
        AZURE_CLIENT_ID: "core-mi",
      }),
    );
    deps.makeConnector({
      id: "s1",
      kind: "sharepoint",
      config: {},
      labelSource: "none",
    } as never);
    const env = mocks.createConnector.mock.calls[0]?.[1] as {
      microsoft: { auth: unknown; tokenExchangeAudience: string };
    };
    expect(env.microsoft.auth).toEqual({
      kind: "managed-identity",
      managedIdentityClientId: "core-mi",
    });
    expect(env.microsoft.tokenExchangeAudience).toBe(
      "api://AzureADTokenExchangeUSGov",
    );
  });
});

describe("buildWorkerDeps", () => {
  it("hands the content scanner the graph's own egress policy", () => {
    const base = core();
    buildWorkerDeps(base);
    const opts = mocks.createContentScanner.mock.calls[0]?.[1] as {
      egressPolicy: unknown;
    };
    expect(opts.egressPolicy).toBe(base.egressPolicy);
  });

  it("keeps the core graph and its close() on the worker deps", () => {
    const base = core();
    const deps = buildWorkerDeps(base);
    for (const key of [
      "config",
      "logger",
      "db",
      "queue",
      "embedder",
      "contentScreen",
      "auditLogSink",
      "egressPolicy",
      "close",
    ] as const) {
      expect(deps[key]).toBe(base[key]);
    }
    expect(deps.pack).toEqual({ name: "test-pack" });
    expect(deps.contentScreenMode).toBe("enforce");
  });
});
