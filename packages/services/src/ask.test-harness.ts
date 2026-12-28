import { vi } from "vitest";
import type { RetrievalResult } from "@rag/core";
import type { NewAuditLog } from "@rag/db";
import type { AuditCaller } from "./audit.js";
import type { ServiceDeps } from "./deps.js";

/** Who the service tests retrieve as, unless a test is about the caller. */
export const ADMIN_CALLER: AuditCaller = {
  principal: { kind: "admin" },
  channel: "api",
};

/** A `db` that records every `audit_log` row and does nothing else. */
export function auditDb(): { db: ServiceDeps["db"]; rows: NewAuditLog[] } {
  const rows: NewAuditLog[] = [];
  const db = {
    insert: () => ({
      values: async (row: NewAuditLog) => {
        rows.push(row);
      },
    }),
    // Every answer reads its sources' prompts after retrieval; none stored.
    select: () => ({ from: () => ({ where: async () => [] }) }),
  } as unknown as ServiceDeps["db"];
  return { db, rows };
}

export function retrievalResult(
  id: string,
  docId = `doc-${id}`,
): RetrievalResult {
  return {
    chunkId: `chunk-${id}`,
    documentId: docId,
    score: 1,
    text: `text ${id}`,
    document: {
      id: docId,
      sourceId: "src",
      externalId: id,
      title: `Doc ${docId}`,
      url: undefined,
      metadata: {},
    },
    chunk: { id: `chunk-${id}`, ordinal: 0, headingPath: [] },
  } as unknown as RetrievalResult;
}

/** Build ServiceDeps with mockable retriever/generator; other deps unused here. */
export function makeDeps(opts: {
  generator: ServiceDeps["generator"];
  search: ReturnType<typeof vi.fn>;
}): ServiceDeps {
  return {
    db: auditDb().db,
    queue: {} as ServiceDeps["queue"],
    retriever: { search: opts.search } as unknown as ServiceDeps["retriever"],
    generator: opts.generator,
    logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
    embedder: { name: "test-embedder", model: "test-embedding-model" },
    auditLogContent: "none",
    generationModel: null,
    protectedTermHasher: null,
    // The production defaults: GENERATION_SENSITIVE_POLICY and
    // SENSITIVE_PATTERN_SETS unset.
    sensitivePolicy: "block",
    sensitivePatternSets: ["us-identifiers"],
    neverAllowLabels: [],
  };
}

export const DEFAULT_TOP_K = 8;
