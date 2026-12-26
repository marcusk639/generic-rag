import pino from "pino";
import { CompositeChunker, HttpParserClient } from "@rag/rag";
import {
  createDbLabelGate,
  runIngestion,
  type LabelGateLoader,
  type PipelineRunResult,
} from "@rag/ingestion";
import {
  loadPack,
  type Connector,
  type ContentScreen,
  type EmbeddingProvider,
  type LoadedPack,
  type ObjectStore,
} from "@rag/core";
import { aclReadMarker, getSource, type Db } from "@rag/db";
import { env, TEST_SCANNER_PACK_DIR } from "../env.js";
import { FakeEmbedder } from "@rag/test-fixtures";

/**
 * The pipeline refuses to run without a scanner pack, so e2e wires the real
 * one rather than a stub: these specs are the only place the whole ingestion
 * path runs end-to-end, and a stub pack would exercise a redaction layer that
 * ships to nobody. Loaded once — `loadPack` reads and compiles from disk.
 */
const DEFAULT_PACK: LoadedPack = loadPack(TEST_SCANNER_PACK_DIR);

/**
 * Drive the ingestion pipeline synchronously, bypassing pg-boss. The worker
 * uses pg-boss to gate concurrency in production; for tests we want a single
 * deterministic awaitable that produces the same DB end-state.
 *
 * Returns the pipeline's result so specs can assert on counts.
 */
export async function runOneIngestion(
  db: Db,
  sourceId: string,
  connector: Connector,
  overrides?: {
    chunkSize?: number;
    chunkOverlap?: number;
    /**
     * Defaults to `FakeEmbedder` (deterministic, no network) so every
     * existing spec is unaffected. Pass a real provider (see
     * `eval/run-real-eval.ts`) to seed a corpus with real vectors — the
     * embedder used here MUST match the one passed to the retriever that
     * later queries this corpus, or dense scores are meaningless (comparing
     * vectors from two different embedding spaces).
     */
    embedder?: EmbeddingProvider;
    /**
     * Defaults to the `packs/default` scanner pack. Override to exercise a
     * different scanner set; the pipeline rejects a missing or empty pack.
     */
    pack?: LoadedPack;
    /** LABELS_NEVER_ALLOW for this run (default none). */
    neverAllowLabels?: string[];
    /** Replace the DB-backed label gate loader (to simulate a stale policy). */
    labelGate?: LabelGateLoader;
    /** Retry earlier failed documents before listing (default false). */
    retryFailed?: boolean;
    /** The deterministic content screen (default none, as before). */
    contentScreen?: ContentScreen;
    /** Stores originals for the download route (default none). */
    objectStore?: ObjectStore;
  },
): Promise<PipelineRunResult> {
  const logger = pino({ level: "silent" });
  const parser = new HttpParserClient(env.parserUrl, 60_000, env.parserSecret);
  const chunker = new CompositeChunker({
    markdown: {
      chunkSize: overrides?.chunkSize ?? 800,
      chunkOverlap: overrides?.chunkOverlap ?? 120,
    },
    table: {
      chunkSize: overrides?.chunkSize ?? 800,
      rowOverlap: 2,
    },
  });
  const embedder = overrides?.embedder ?? new FakeEmbedder();
  const source = await getSource(db, sourceId);
  if (!source) throw new Error(`runOneIngestion: no source ${sourceId}`);

  return runIngestion(
    sourceId,
    connector,
    null, // cursor
    {
      concurrency: 2,
      pageSize: 50,
      retryFailed: overrides?.retryFailed ?? false,
    },
    {
      db,
      parser,
      chunker,
      embedder,
      logger,
      // The label gate exactly as the worker wires it: the source row's own
      // label and label source, and the database catalogue and policy.
      // `createCustomSource` gives sources the allowed test label.
      sourceLabel: {
        labelSource: source.labelSource,
        declaredLabelId: source.labelId,
      },
      labelGate:
        overrides?.labelGate ??
        createDbLabelGate(db, overrides?.neverAllowLabels ?? []),
      aclReadMarker: () => aclReadMarker(db),
      pack: overrides?.pack ?? DEFAULT_PACK,
      ...(overrides?.contentScreen
        ? { contentScreen: overrides.contentScreen }
        : {}),
      ...(overrides?.objectStore ? { objectStore: overrides.objectStore } : {}),
    },
  );
}
