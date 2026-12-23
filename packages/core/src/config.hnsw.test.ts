import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";

const BASE_ENV = {
  DATABASE_URL: "postgres://u:p@localhost:5432/db",
  EMBEDDING_PROVIDER: "gemini",
  API_TOKENS: "tok1",
} as NodeJS.ProcessEnv;

describe("loadConfig — HNSW iterative scan", () => {
  it("defaults to strict_order with no tuple cap", () => {
    const { retrieval } = loadConfig({ ...BASE_ENV });
    expect(retrieval.hnswIterativeScan).toBe("strict_order");
    expect(retrieval.hnswMaxScanTuples).toBeUndefined();
  });

  it("accepts off and relaxed_order", () => {
    expect(
      loadConfig({ ...BASE_ENV, HNSW_ITERATIVE_SCAN: "off" }).retrieval
        .hnswIterativeScan,
    ).toBe("off");
    expect(
      loadConfig({ ...BASE_ENV, HNSW_ITERATIVE_SCAN: "relaxed_order" })
        .retrieval.hnswIterativeScan,
    ).toBe("relaxed_order");
  });

  it("refuses an unknown mode", () => {
    expect(() =>
      loadConfig({ ...BASE_ENV, HNSW_ITERATIVE_SCAN: "on" }),
    ).toThrow();
  });

  it("parses HNSW_MAX_SCAN_TUPLES as a positive integer", () => {
    expect(
      loadConfig({ ...BASE_ENV, HNSW_MAX_SCAN_TUPLES: "40000" }).retrieval
        .hnswMaxScanTuples,
    ).toBe(40000);
  });

  it.each(["0", "-5", "1.5", "lots"])(
    "refuses HNSW_MAX_SCAN_TUPLES=%s",
    (value) => {
      expect(() =>
        loadConfig({ ...BASE_ENV, HNSW_MAX_SCAN_TUPLES: value }),
      ).toThrow();
    },
  );
});
