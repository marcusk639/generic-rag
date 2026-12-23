/**
 * One-off ops script: re-embed every chunk's stored text in place with the
 * configured embedding provider, so stored chunk vectors and retrieval query
 * vectors live in the SAME space (e.g. after switching providers or models).
 *
 * The embedder is built through the same gate as the runtime: under
 * COMPLIANCE_MODE=strict, hosted providers are refused unless approved
 * (see `createEmbeddingProvider`). Idempotent: re-running with the same model
 * produces the same vectors. Rewrites `embedding` / `embedding_provider` /
 * `embedding_model` for all chunks.
 *
 * Run FROM THE REPO ROOT (credentials from env only — never committed):
 *   EMBEDDING_PROVIDER=<provider> <provider env vars> DATABASE_URL=... \
 *     node_modules/.bin/tsx scripts/reembed-chunks.ts
 *
 * Not via `pnpm --filter @rag/scripts exec`: that runs with `scripts/` as the
 * working directory, and the strict checks (the `vendor-dpa-*.md` DPA
 * file and the default Azure approval-record path) resolve against the
 * working directory, so they would look under `scripts/docs/compliance/`.
 */
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { EgressPolicy, loadConfig } from "@rag/core";
import type { Config } from "@rag/core";
import { createEmbeddingProvider } from "@rag/rag";
import type { EmbeddingProvider } from "@rag/core";
import { createDb, databaseAuthFor, pgSslOption } from "@rag/db";

export function buildReembedEmbedder(
  config: Config,
  deps?: { egressPolicy?: EgressPolicy },
): EmbeddingProvider {
  return createEmbeddingProvider(config.embedding, {
    egressPolicy: deps?.egressPolicy ?? EgressPolicy.fromEnv(),
    complianceMode: config.complianceMode,
    warn: (m) => console.warn(m),
    sensitivePatternSets: config.sensitivePatternSets,
  });
}

async function main(): Promise<void> {
  const config = loadConfig();
  const embedder = buildReembedEmbedder(config);
  const { pool, close } = createDb(config.databaseUrl, {
    ssl: pgSslOption(config.databaseSsl),
    auth: databaseAuthFor(
      config.databaseAuth,
      config.cloud.azure,
      config.azureClientId,
    ),
  });

  try {
    const { rows } = await pool.query<{ id: string; text: string }>(
      "select id, text from chunks order by id",
    );
    console.log(
      `Re-embedding ${rows.length} chunks with ${config.embedding.provider}/${config.embedding.model} (${config.embedding.dimensions}d) ...`,
    );

    let updated = 0;
    for (const row of rows) {
      const { vector } = await embedder.embed(row.text);
      if (vector.length !== config.embedding.dimensions) {
        throw new Error(
          `Chunk ${row.id}: got ${vector.length}d, expected ${config.embedding.dimensions}d`,
        );
      }
      // pgvector text literal: '[v1,v2,...]'.
      const literal = `[${vector.join(",")}]`;
      await pool.query(
        "update chunks set embedding = $1, embedding_provider = $2, embedding_model = $3 where id = $4",
        [literal, config.embedding.provider, config.embedding.model, row.id],
      );
      updated++;
      if (updated % 25 === 0 || updated === rows.length) {
        console.log(`  ${updated}/${rows.length}`);
      }
    }

    console.log(`Done. Updated ${updated} chunks.`);
  } finally {
    await close();
  }
}

// Run `main` only when executed directly, so tests can import
// `buildReembedEmbedder` without touching a database.
const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(realpathSync(entry)).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
