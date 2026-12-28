import { buildServer } from "@rag/api";
import { Retriever, type Generator } from "@rag/rag";
import {
  EgressPolicy,
  type ContentScreen,
  type Config,
  type GroupResolver,
  type ObjectStore,
  type ProtectedTermHasher,
} from "@rag/core";
import {
  buildContentScreen,
  buildScopeResolverDeps,
  resolveSensitivePolicy,
  type CoreDeps,
} from "@rag/runtime";
import type {
  FastifyInstance,
  InjectOptions,
  LightMyRequestResponse,
} from "fastify";
import type { Db } from "@rag/db";
import type { PgBoss } from "pg-boss";
import pino from "pino";
import { TEST_API_TOKEN, makeTestConfig } from "../env.js";
import { FakeEmbedder } from "@rag/test-fixtures";

/**
 * Spin up a Fastify instance in-process with the FakeEmbedder + an optional
 * fake Generator wired into the CoreDeps. Returns the app and a typed `inject()`
 * helper preconfigured with the test bearer token.
 *
 * The app does NOT bind a port — every test runs via Fastify's inject API.
 */
export async function buildTestApi(opts: {
  db: Db;
  generator?: Generator | null;
  queue?: PgBoss; // optional — sources/sync isn't covered, but CoreDeps requires it
  /** Adjust the test config (e.g. add API_PRINCIPALS entries). */
  configure?: (config: Config) => Config;
  /** Defaults to the screen the runtime builds from the test config (identifiers only, no dictionary). */
  contentScreen?: ContentScreen;
  /** Hashes protected-term imports (default null: list writes are refused). */
  protectedTermHasher?: ProtectedTermHasher | null;
  /** Caller-group resolver for per-document ACLs (default none: ACL_ENFORCEMENT off). */
  groupResolver?: GroupResolver;
  /** Originals store for the download route (default none: download is 404). */
  objectStore?: ObjectStore;
}): Promise<{
  app: FastifyInstance;
  config: Config;
  inject: TestInject;
  close: () => Promise<void>;
}> {
  const config = (opts.configure ?? ((c: Config) => c))(makeTestConfig());
  const logger = pino({ level: "silent" });

  const embedder = new FakeEmbedder();
  const retriever = new Retriever(opts.db, embedder, {
    topK: config.retrieval.defaultTopK,
    denseWeight: config.retrieval.hybridDenseWeight,
    sparseWeight: config.retrieval.hybridSparseWeight,
    neverAllowLabels: config.labels.neverAllow,
    iterativeScan: config.retrieval.hnswIterativeScan,
    maxScanTuples: config.retrieval.hnswMaxScanTuples,
  });

  // pg-boss is required by the CoreDeps interface even though we never invoke any
  // route that uses it. Provide a stub that satisfies the type contract.
  const queueStub = opts.queue ?? (stubQueue() as unknown as PgBoss);

  const deps: CoreDeps = {
    config,
    logger,
    db: opts.db,
    queue: queueStub,
    retriever,
    embedder,
    generator: opts.generator ?? null,
    contentScreen:
      opts.contentScreen ??
      (await buildContentScreen(config.contentScreen, logger)),
    // Resolved as `buildCoreDeps` resolves it, from the same config.
    sensitivePolicy: resolveSensitivePolicy(
      config.complianceMode,
      config.sensitivePolicy,
    ),
    sensitivePatternSets: config.sensitivePatternSets,
    neverAllowLabels: config.labels.neverAllow,
    // No object store unless a spec passes one: the download route then
    // returns 404, which is the intended disabled behavior.
    objectStore: opts.objectStore ?? null,
    signedUrlTtlSeconds: null,
    auditLogSink: null,
    egressPolicy: EgressPolicy.fromEnv(),
    auditLogContent: config.auditLogContent,
    generationModel: config.generation?.model ?? null,
    protectedTermHasher: opts.protectedTermHasher ?? null,
    ...(opts.groupResolver ? { groupResolver: opts.groupResolver } : {}),
    // Knowledge bases and OIDC user grants, from the same config.
    scopeResolver: buildScopeResolverDeps(config, opts.db, opts.groupResolver),
    close: async () => undefined, // owned by the spec, not by the harness
  };

  const app = await buildServer({ config, logger, deps });
  await app.ready();

  const inject: TestInject = async (req) => {
    const opts: InjectOptions = {
      ...req,
      headers: {
        authorization: `Bearer ${TEST_API_TOKEN}`,
        ...(req.headers ?? {}),
      },
    };
    return app.inject(opts);
  };

  return {
    app,
    config,
    inject,
    close: async () => {
      await app.close();
    },
  };
}

export type TestInject = (
  req: InjectOptions,
) => Promise<LightMyRequestResponse>;

// ----------------------------------------------------------------------------
// pg-boss stub — minimal surface to satisfy the CoreDeps type without spinning up
// the real queue. None of the routes we test call into it.
// ----------------------------------------------------------------------------
function stubQueue(): Pick<PgBoss, "stop"> {
  return {
    stop: async () => undefined,
  } as unknown as PgBoss;
}
