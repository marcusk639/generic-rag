import { describe, expect, it, vi } from "vitest";
import pino from "pino";
import { EgressPolicy, loadConfig } from "@rag/core";
import type { CoreDeps } from "@rag/runtime";

const mocks = vi.hoisted(() => ({
  loadPack: vi.fn(() => ({ name: "test-pack" })),
  createContentScanner: vi.fn((_cfg: unknown, _opts: unknown) => undefined),
}));

vi.mock("@rag/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@rag/core")>();
  return { ...actual, loadPack: mocks.loadPack };
});

vi.mock("@rag/rag", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@rag/rag")>();
  return { ...actual, createContentScanner: mocks.createContentScanner };
});

const { buildWorkerDeps } = await import("./deps.js");

function core(): CoreDeps {
  const config = loadConfig({
    DATABASE_URL: "postgres://u:p@localhost:5432/db",
    EMBEDDING_PROVIDER: "gemini",
    API_TOKENS: "tok1",
    GEMINI_API_KEY: "k",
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
