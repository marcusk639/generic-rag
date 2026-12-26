import pino from "pino";
import { sql } from "drizzle-orm";
import { CompositeChunker, HttpParserClient } from "@rag/rag";
import {
  createDbLabelGate,
  runIngestion,
  type PipelineRunResult,
} from "@rag/ingestion";
import {
  loadPack,
  type Connector,
  type EmbeddingProvider,
  type LoadedPack,
} from "@rag/core";
import {
  aclReadMarker,
  appendPolicyVersion,
  createLabel,
  createSource,
  getCurrentPolicy,
  listLabels,
  type Db,
} from "@rag/db";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { E2E_ENV } from "../env.js";
import { FIXTURE_SOURCE_NAME } from "../fixtures/corpus.js";

// The pipeline refuses to run without a scanner pack; wire the real one.
// Resolved from import.meta.url (matching stack.ts / global-setup.ts)
// rather than process.cwd() — a cwd-relative path only works when the
// invocation happens to run from the package directory, and breaks with a
// confusing pack-not-found error when run from the repo root.
const DEFAULT_PACK: LoadedPack = loadPack(
  join(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    "..",
    "..",
    "..",
    "packs",
    "default",
  ),
);

/**
 * Truncate every application table. Copied from tests/e2e/src/helpers/db.ts —
 * `@rag/e2e` has no build/exports so it cannot be imported from here (see the
 * copy-don't-import decision recorded for this package).
 *
 * Called at the start of `seedCorpus()` so re-running the suite doesn't
 * accumulate documents across runs (which would break the "exactly one
 * distinct embedding_model" coherence assertion for the wrong reason).
 *
 * Order matters because of FKs: chunks → documents → ingestion_jobs →
 * sources. `RESTART IDENTITY CASCADE` makes UUID PKs noisy-but-safe; we use it
 * so we don't have to enumerate dependents.
 */
export async function truncateAll(db: Db): Promise<void> {
  await db.execute(sql`
    TRUNCATE TABLE chunks, documents, ingestion_jobs, sources,
      label_policy_allowed_labels, label_policy_versions, sensitivity_labels
    RESTART IDENTITY CASCADE
  `);
}

/** Find-or-create the fixture label, and a policy allowing it if none exists. */
async function ensureFixtureLabel(db: Db): Promise<string> {
  const name = "web-e2e-open";
  const existing = (await listLabels(db)).find((l) => l.name === name);
  if (existing) return existing.id;
  const label = await createLabel(db, {
    name,
    rank: 0,
    externalId: null,
    exposeSourceUrl: true,
    description: "web e2e fixtures",
    createdBy: "web-e2e",
  });
  if (label.status !== "ok") throw new Error("could not create test label");
  if (!(await getCurrentPolicy(db))) {
    await appendPolicyVersion(db, {
      allowedLabelIds: [label.label.id],
      identifierEscalationLabelId: null,
      termEscalationLabelId: null,
      actor: "web-e2e",
      reason: "web e2e fixtures",
    });
  }
  return label.label.id;
}

/**
 * Create the fixture source with a label that is allowed and exposes source
 * URLs, plus a policy allowing it: a fresh database indexes and serves
 * nothing until labels are configured. Call after `truncateAll`.
 */
export async function createFixtureSource(
  db: Db,
  name: string = FIXTURE_SOURCE_NAME,
): Promise<string> {
  const labelId = await ensureFixtureLabel(db);
  const row = await createSource(db, {
    kind: "custom",
    name,
    config: {},
    labelId,
  });
  return row.id;
}

export async function runOneIngestion(
  db: Db,
  sourceId: string,
  connector: Connector,
  overrides: { chunkSize: number; embedder: EmbeddingProvider },
): Promise<PipelineRunResult> {
  const logger = pino({ level: "silent" });
  const parser = new HttpParserClient(E2E_ENV.PARSER_URL, 60_000, undefined);
  const chunker = new CompositeChunker({
    markdown: { chunkSize: overrides.chunkSize, chunkOverlap: 120 },
    table: { chunkSize: overrides.chunkSize, rowOverlap: 2 },
  });
  const labelId =
    (
      await db.execute<{ label_id: string | null }>(
        sql`SELECT label_id FROM sources WHERE id = ${sourceId}`,
      )
    ).rows[0]?.label_id ?? null;

  return runIngestion(
    sourceId,
    connector,
    null, // cursor
    { concurrency: 2, pageSize: 50 },
    {
      db,
      parser,
      chunker,
      embedder: overrides.embedder,
      logger,
      // The fixture source carries the allowed test label (createFixtureSource).
      sourceLabel: { labelSource: "declared", declaredLabelId: labelId },
      labelGate: createDbLabelGate(db, []),
      aclReadMarker: () => aclReadMarker(db),
      pack: DEFAULT_PACK,
    },
  );
}
