import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer, resolveMcpSession } from "@rag/mcp";
import { Retriever, type Generator } from "@rag/rag";
import { EgressPolicy, type Config, type GroupResolver } from "@rag/core";
import type { Db } from "@rag/db";
import {
  buildAuthProvider,
  buildContentScreen,
  resolveSensitivePolicy,
  type CoreDeps,
} from "@rag/runtime";
import { FakeEmbedder } from "@rag/test-fixtures";
import pino from "pino";
import { makeTestConfig } from "../env.js";

/**
 * An MCP session as production builds one: `authorization` goes through the real
 * auth provider and `resolveMcpSession`, and a real SDK client talks to the real
 * server over the in-memory transport. Only the embedder and generator are fake.
 * Mirrors `buildTestApi`, so the two transports can be compared.
 */
export async function buildTestMcp(opts: {
  db: Db;
  authorization: string;
  generator?: Generator | null;
  configure?: (config: Config) => Config;
  /** Caller-group resolver for per-document ACLs (default none). */
  groupResolver?: GroupResolver;
}): Promise<{ client: Client; close: () => Promise<void> }> {
  const config = (opts.configure ?? ((c: Config) => c))(makeTestConfig());
  const logger = pino({ level: "silent" });
  const embedder = new FakeEmbedder();
  const deps: CoreDeps = {
    config,
    db: opts.db,
    retriever: new Retriever(opts.db, embedder, {
      topK: config.retrieval.defaultTopK,
      denseWeight: config.retrieval.hybridDenseWeight,
      sparseWeight: config.retrieval.hybridSparseWeight,
      neverAllowLabels: config.labels.neverAllow,
      iterativeScan: config.retrieval.hnswIterativeScan,
      maxScanTuples: config.retrieval.hnswMaxScanTuples,
    }),
    embedder,
    // No tool under test enqueues a job.
    queue: {} as CoreDeps["queue"],
    generator: opts.generator ?? null,
    contentScreen: await buildContentScreen(config.contentScreen, logger),
    // Resolved as `buildCoreDeps` resolves it, from the same config.
    sensitivePolicy: resolveSensitivePolicy(
      config.complianceMode,
      config.sensitivePolicy,
    ),
    sensitivePatternSets: config.sensitivePatternSets,
    neverAllowLabels: config.labels.neverAllow,
    objectStore: null,
    signedUrlTtlSeconds: null,
    auditLogSink: null,
    egressPolicy: EgressPolicy.fromEnv(),
    close: async () => undefined,
    logger,
    auditLogContent: config.auditLogContent,
    generationModel: config.generation?.model ?? null,
    protectedTermHasher: null,
    ...(opts.groupResolver ? { groupResolver: opts.groupResolver } : {}),
  };
  const session = await resolveMcpSession(
    buildAuthProvider(config, logger),
    opts.authorization,
    opts.groupResolver ? { groupResolver: opts.groupResolver } : {},
  );
  const server = buildServer({ deps, logger, ...session });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "e2e", version: "0" });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}
