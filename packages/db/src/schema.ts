import { sql } from "drizzle-orm";
import {
  pgTable,
  uuid,
  text,
  jsonb,
  timestamp,
  integer,
  bigint,
  real,
  vector,
  index,
  uniqueIndex,
  pgEnum,
  customType,
  boolean,
} from "drizzle-orm/pg-core";
import { EMBEDDING_COLUMN_DIMENSIONS } from "./embedding-dimensions.js";
import { labelSourceEnum, sensitivityLabels } from "./schema-labels.js";

// ----------------------------------------------------------------------------
// tsvector custom type — Drizzle has no native tsvector primitive, so we
// declare it ourselves. The column is populated by a trigger (see migration).
// ----------------------------------------------------------------------------
const tsvector = customType<{ data: string }>({
  dataType() {
    return "tsvector";
  },
});

// ----------------------------------------------------------------------------
// Enums
// ----------------------------------------------------------------------------
export const sourceKindEnum = pgEnum("source_kind", [
  "sharepoint",
  "gdrive",
  "gmail",
  "outlook",
  "custom",
  "git-markdown",
  "ecfr-part4",
]);

export const ingestionStatusEnum = pgEnum("ingestion_status", [
  "pending",
  "running",
  "completed",
  "failed",
]);

/** Per-document ACL mode (D-39, migration 0029). */
export const aclModeEnum = pgEnum("acl_mode", ["source", "document"]);

/** DEPRECATED (migration 0026): superseded by `sources.label_id`. Kept, unread,
 *  so a not-yet-redeployed api keeps working during the worker-first deploy. */
export const dataClassEnum = pgEnum("data_class", [
  "general",
  "research",
  "sop",
  "client_confidential",
]);
export type DataClass = (typeof dataClassEnum.enumValues)[number];

/** Librarian-facing content-type taxonomy for a document (Phase 2 of
 *  docs/archive/plans/PLAN-KB-GOVERNANCE-AND-USAGE-ANALYTICS.md): "is this an SOP, a
 *  template, a research note, or an example file." Distinct from
 *  the sensitivity labels (schema-labels.ts), which gate what is indexed — do
 *  NOT conflate the two. */
export const contentTypeEnum = pgEnum("content_type", [
  "sop",
  "template",
  "research_note",
  "example",
  "general",
]);
export type ContentType = (typeof contentTypeEnum.enumValues)[number];

// ----------------------------------------------------------------------------
// sources — one row per configured external system (a SharePoint site, a
// Gmail mailbox, a Drive folder, etc.)
// ----------------------------------------------------------------------------
export const sources = pgTable(
  "sources",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`uuid_generate_v4()`),
    kind: sourceKindEnum("kind").notNull(),
    name: text("name").notNull(),
    /** Connector-specific config (tenant id, folder id, query filter, etc.) */
    config: jsonb("config").notNull().$type<Record<string, unknown>>(),
    /** Opaque delta cursor for incremental sync. Null = next sync is full. */
    cursor: text("cursor"),
    lastSyncedAt: timestamp("last_synced_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    /** DEPRECATED, unread since 0026 — see `dataClassEnum`. */
    dataClass: dataClassEnum("data_class").notNull().default("general"),
    /** Declared sensitivity label. Null = no usable label: documents refused. */
    labelId: uuid("label_id").references(() => sensitivityLabels.id),
    /** declared | file | file-required — see @rag/core `LabelSource`. */
    labelSource: labelSourceEnum("label_source").notNull().default("declared"),
  },
  (table) => ({
    kindIdx: index("sources_kind_idx").on(table.kind),
  }),
);

// ----------------------------------------------------------------------------
// documents — one row per ingested logical document (file, email, etc.)
// (sourceId, externalId) is unique so re-ingesting the same source document
// updates rather than duplicates.
// ----------------------------------------------------------------------------
export const documents = pgTable(
  "documents",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`uuid_generate_v4()`),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => sources.id, { onDelete: "cascade" }),
    /** Stable id assigned by the source (drive file id, message id, etc.) */
    externalId: text("external_id").notNull(),
    title: text("title").notNull(),
    mimeType: text("mime_type").notNull(),
    /** ISO timestamp the source reports as "last modified" */
    sourceModifiedAt: timestamp("source_modified_at", { withTimezone: true }),
    /** SHA-256 of the parsed markdown — if unchanged, skip re-chunking + re-embedding */
    contentHash: text("content_hash").notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }),
    /** Free-form metadata (path, author, url, email fields, etc.) */
    metadata: jsonb("metadata").notNull().$type<Record<string, unknown>>(),
    /** Cached parsed markdown for quick retrieval of full document */
    markdown: text("markdown").notNull(),
    /**
     * Object-store location of the ORIGINAL file bytes, so a cited document can
     * be downloaded as-is. Null when originals are not stored (object storage
     * disabled, an upload failure, or a document ingested before storage was
     * enabled).
     */
    storageKey: text("storage_key"),
    /** Storage location label, e.g. `s3://bucket`; written, never read back. */
    storageBucket: text("storage_bucket"),
    originalSizeBytes: bigint("original_size_bytes", { mode: "number" }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    /** Librarian-facing content type; null = unclassified. Deliberately NOT in
     *  `upsertDocument`'s column lists (document-upsert.ts), so a re-sync
     *  never clobbers a human-set value. Distinct from sensitivity labels. */
    contentType: contentTypeEnum("content_type"),
    /** Maintainer's IdP/user id (opaque string — not a DB FK), matching the
     *  `accessGroupMembers.userId` precedent. Same re-sync-safety rule as
     *  `contentType` applies: never add to `upsertDocument`'s SET clause. */
    ownerId: text("owner_id"),
    /** Free-text lifecycle status: "draft" | "active" | "archived" — matches
     *  the free-text-status precedent (`ingestLog.action`, `pendingUploads.status`)
     *  rather than a third pgEnum. Same re-sync-safety rule as `contentType`. */
    lifecycleStatus: text("lifecycle_status").notNull().default("active"),
    /** Final (highest-ranked) label the ingest gate assigned; shown in citations. */
    labelId: uuid("label_id").references(() => sensitivityLabels.id),
    /** Labels the gate required (all must stay allowed to be served). */
    gateLabelIds: uuid("gate_label_ids")
      .array()
      .notNull()
      .default(sql`'{}'`),
    /** Set by the policy-tightening sweep; cleared only by a successful re-ingest. */
    quarantinedAt: timestamp("quarantined_at", { withTimezone: true }),
    quarantineReason: text("quarantine_reason"),
    /** D-39: 'document' serves the row only to callers matching its
     *  `document_acl_entries`. Written only by document-acl.ts and the upsert. */
    aclMode: aclModeEnum("acl_mode").notNull().default("source"),
    /** Last successful ACL read; null while unread or unreadable. */
    aclSyncedAt: timestamp("acl_synced_at", { withTimezone: true }),
  },
  (table) => ({
    labelIdx: index("documents_label_idx").on(table.labelId),
    sourceExternalIdx: uniqueIndex("documents_source_external_idx").on(
      table.sourceId,
      table.externalId,
    ),
    sourceIdx: index("documents_source_idx").on(table.sourceId),
    contentHashIdx: index("documents_content_hash_idx").on(table.contentHash),
  }),
);

// ----------------------------------------------------------------------------
// chunks — one row per embedded slice of a document. `embedding` is a
// pgvector(768) column (see packages/db/AGENTS.md, the 768-dimension chain).
// IMPORTANT: if you change embedding model dimensions, this column needs to
// be re-typed and the HNSW index rebuilt. See migration file 0000_init.sql
// for the manual statements (Drizzle can't yet diff vector dimensions cleanly).
// ----------------------------------------------------------------------------
export const chunks = pgTable(
  "chunks",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`uuid_generate_v4()`),
    documentId: uuid("document_id")
      .notNull()
      .references(() => documents.id, { onDelete: "cascade" }),
    /** Position within the document (0-indexed) */
    ordinal: integer("ordinal").notNull(),
    /** SHA-256 of the chunk text — dedupe key */
    hash: text("hash").notNull(),
    text: text("text").notNull(),
    tokenCount: integer("token_count").notNull(),
    /** Heading path at this chunk's location (["Intro", "Setup"]) */
    headingPath: jsonb("heading_path").$type<string[]>().notNull().default([]),
    /** PDF/Word page number, when known */
    page: integer("page"),
    /**
     * Dense vector — 768 dims for Gemini text-embedding-004.
     * NOT NULL: the pipeline always embeds before inserting (see
     * @rag/ingestion/src/pipeline.ts — embedBatch runs before replaceChunks).
     * Keeping this nullable would mean dense retrieval silently skips chunks
     * whose embedding step failed without any other signal.
     */
    embedding: vector("embedding", {
      dimensions: EMBEDDING_COLUMN_DIMENSIONS,
    }).notNull(),
    embeddingProvider: text("embedding_provider").notNull(),
    embeddingModel: text("embedding_model").notNull(),
    /** tsvector for BM25-style sparse retrieval — auto-populated by trigger */
    tsv: tsvector("tsv"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    documentIdx: index("chunks_document_idx").on(table.documentId),
    documentOrdinalIdx: uniqueIndex("chunks_document_ordinal_idx").on(
      table.documentId,
      table.ordinal,
    ),
    hashIdx: index("chunks_hash_idx").on(table.hash),
    // ⚠️ SOURCE-OF-TRUTH WARNING — DO NOT "fix" the diff by deleting indexes.
    // ────────────────────────────────────────────────────────────────────────
    // The two indexes that actually MAKE RETRIEVAL WORK are NOT declared here:
    //   • chunks_embedding_hnsw_idx — HNSW, vector_cosine_ops (dense ANN search)
    //   • chunks_tsv_idx            — GIN on `tsv`            (sparse full-text)
    // Plus the `chunks_tsv_update` trigger + `chunks_tsv_trigger()` function
    // that populate `tsv`.
    //
    // These three objects are OWNED BY `packages/db/drizzle/0000_init.sql`
    // (lines ~100–122), because Drizzle cannot express HNSW opclass options or
    // a plpgsql trigger. They are therefore INVISIBLE to Drizzle's model, so a
    // `drizzle-kit generate` will diff them as "removed" and emit `DROP INDEX`.
    // Dropping them throws NO error and breaks NO test — dense + sparse search
    // just collapse to sequential scans and queries quietly get slow.
    //
    // DO NOT add these to the schema to "silence" the diff, and DO NOT apply a
    // generated migration that drops them. The migration is the owner. The
    // regression guard `assertRequiredIndexes()` (see required-indexes.ts,
    // wired into api/mcp/worker startup) fails fast if either index ever goes
    // missing — keep `REQUIRED_SEARCH_INDEXES` in sync with 0000_init.sql.
  }),
);

// ----------------------------------------------------------------------------
// ingestion_jobs — bookkeeping for sync runs. (pg-boss owns its own job
// state in the `pgboss` schema; this is human-readable run history.)
// ----------------------------------------------------------------------------
export const ingestionJobs = pgTable(
  "ingestion_jobs",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`uuid_generate_v4()`),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => sources.id, { onDelete: "cascade" }),
    status: ingestionStatusEnum("status").notNull().default("pending"),
    /** "full" or "incremental" */
    mode: text("mode").notNull(),
    documentsProcessed: integer("documents_processed").notNull().default(0),
    documentsFailed: integer("documents_failed").notNull().default(0),
    chunksCreated: integer("chunks_created").notNull().default(0),
    // A safety gate refused these documents; they are neither indexed nor
    // "failed". Counted separately so a run that quarantined most of a
    // source cannot read as a clean success after the process exits.
    documentsQuarantined: integer("documents_quarantined").notNull().default(0),
    // The subset of the above that a BROKEN gate refused (scanner threw or
    // was unreachable, redaction threw, pack missing/empty) rather than one
    // working as designed. Only this one means a fault: Layer 3 escalation is
    // ordinary, so a source whose documents mostly quarantine is a sensitive
    // source, not a broken pipeline. The worker's guard keys on this column.
    documentsQuarantinedGateFailure: integer(
      "documents_quarantined_gate_failure",
    )
      .notNull()
      .default(0),
    error: text("error"),
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    sourceStatusIdx: index("ingestion_jobs_source_status_idx").on(
      table.sourceId,
      table.status,
    ),
    createdIdx: index("ingestion_jobs_created_idx").on(table.createdAt),
  }),
);

// ----------------------------------------------------------------------------
// pending_uploads — staging rows for browser-uploaded files awaiting ingestion.
// A `POST /sources/:id/documents` writes the original bytes to the object store
// and records one row here (status "pending"). The `custom` connector claims
// these rows on the next sync (pending -> ingested), turning each into a
// SourceDocument the pipeline parses/chunks/embeds like any other document.
// Scoped to `custom` sources only.
// ----------------------------------------------------------------------------
export const pendingUploads = pgTable(
  "pending_uploads",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`uuid_generate_v4()`),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => sources.id, { onDelete: "cascade" }),
    /** Stable id threaded to the ingested document's `externalId` (UUID). */
    externalId: text("external_id").notNull(),
    /** Original filename, used as the document title in citations. */
    filename: text("filename").notNull(),
    mimeType: text("mime_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    /** Object-store key where the original bytes were written. */
    storageKey: text("storage_key").notNull(),
    /** Storage location label, e.g. `s3://bucket`; written, never read back. */
    storageBucket: text("storage_bucket").notNull(),
    /** "pending" | "ingested" | "failed". Claimed pending -> ingested on sync. */
    status: text("status").notNull().default("pending"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    sourceStatusIdx: index("pending_uploads_source_status_idx").on(
      table.sourceId,
      table.status,
    ),
  }),
);

// ----------------------------------------------------------------------------
// Inferred row types — what queries return / what callers insert
// ----------------------------------------------------------------------------
export type Source = typeof sources.$inferSelect;
export type NewSource = typeof sources.$inferInsert;
export type Document = typeof documents.$inferSelect;
export type NewDocument = typeof documents.$inferInsert;
export type ChunkRow = typeof chunks.$inferSelect;
export type NewChunk = typeof chunks.$inferInsert;
export type IngestionJob = typeof ingestionJobs.$inferSelect;
export type NewIngestionJob = typeof ingestionJobs.$inferInsert;
export type PendingUpload = typeof pendingUploads.$inferSelect;

// ----------------------------------------------------------------------------
// audit_log — one row per ask or search request for regulated-disclosure
// accountability. `endpoint` is `ask` (both ask entry points) or `search`. Written
// async (fire-and-forget); does NOT block the response.
// ----------------------------------------------------------------------------
export const auditLog = pgTable(
  "audit_log",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`uuid_generate_v4()`),
    /** "admin" | "scoped" */
    principalKind: text("principal_kind").notNull(),
    /** Null for admin principals; source-ID list for scoped ones. */
    principalSources: text("principal_sources").array(),
    /**
     * Nullable — the AAD oid when the request was authenticated via a
     * per-user scope-assertion JWT (`InternalScopeAuthProvider`); null for
     * admin/static-token/OIDC-non-subject principals. Stores the raw oid
     * (not hashed): structured retrieval logs need a plain per-user
     * identity — distinct from `questionHash`, which
     * protects question CONTENT, not identity.
     */
    principalSubject: text("principal_subject"),
    /**
     * SHA-256 of the question text (no raw PII stored here), or "refused" when
     * the question was refused for its content. See `AskEventRow.questionHash`.
     */
    questionHash: text("question_hash").notNull(),
    /** "api" | "mcp" | "teams" | "web" */
    channel: text("channel").notNull(),
    /**
     * The configured generation model on every ask row, including one that never
     * reached it (empty retrieval, a refusal). Null on /search.
     */
    model: text("model"),
    /**
     * Regulated-disclosure recordkeeping: which embedding
     * provider/model processed the query text. Populated on EVERY /ask and
     * /search call (both endpoints always embed the query, even /search
     * which has no generation model) — distinct from `model` above, which
     * only covers the generation call and is null for /search.
     */
    embeddingProvider: text("embedding_provider"),
    embeddingModel: text("embedding_model"),
    sourceIds: text("source_ids").array().notNull(),
    chunkIds: text("chunk_ids").array().notNull(),
    docIds: text("doc_ids").array().notNull(),
    retrievedCount: integer("retrieved_count").notNull(),
    /** "ask" | "search" — discriminates which endpoint produced this row. */
    endpoint: text("endpoint").notNull().default("ask"),
    /**
     * Best dense (cosine) similarity among retrieved chunks; null when nothing
     * retrieved, 0 when every hit came from the sparse arm only. Rows written before the `topRelevanceScore` fix hold the
     * max-normalized RRF score instead, which is 1.0 for any non-empty result.
     */
    topScore: real("top_score"),
    /** The answer this row is for; links feedback to answer context. Nullable — pre-0018 rows have none. */
    answerId: text("answer_id"),
    /**
     * Raw question and answer text, retained ONLY when AUDIT_LOG_CONTENT=full.
     * Null otherwise, which is the default — `questionHash` above remains the
     * record that a question was asked, without its content.
     *
     * These are the only two columns in this table that can hold client
     * content, which makes them the only ones with an egress rule:
     * `getAuditLogRowsSince` projects columns explicitly and omits both, so
     * enabling retention never also enables shipping them to
     * AUDIT_SINK_WEBHOOK_URL. Retaining content internally and disclosing it
     * to a third-party log sink are separate decisions, and only the first is
     * what AUDIT_LOG_CONTENT governs.
     */
    questionText: text("question_text"),
    answerText: text("answer_text"),
    /**
     * Prompt provenance (0022, 0028). Null when no model was called and on
     * /search. `consumerPromptId`, `sourcePromptId` reference the prompt tables
     * WITHOUT a foreign key: audit rows outlive what they point at.
     */
    consumerId: text("consumer_id"),
    consumerPromptId: uuid("consumer_prompt_id"),
    sourcePromptId: uuid("source_prompt_id"),
    systemPromptSha256: text("system_prompt_sha256"),
    /**
     * How the request ended (0023): "ok" | "error" | "aborted". Rows from before
     * 0023 read "ok", accurately: only successful requests wrote a row then.
     */
    outcome: text("outcome").notNull().default("ok"),
    /**
     * When `outcome` is "error", `RagError.code`, or "INTERNAL_ERROR" for anything
     * else. Never an error message.
     */
    errorCode: text("error_code"),
    /**
     * Passages the screens removed (0024). Null when screening never ran (and
     * on every pre-0024 row), 0 when it ran and removed nothing. Not shipped.
     */
    screenedOutCount: integer("screened_out_count"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    createdIdx: index("audit_log_created_idx").on(table.createdAt),
    principalKindIdx: index("audit_log_principal_kind_idx").on(
      table.principalKind,
    ),
  }),
);
export type AuditLog = typeof auditLog.$inferSelect;
export type NewAuditLog = typeof auditLog.$inferInsert;

// ----------------------------------------------------------------------------
// consumer_prompts — per-consumer customization of the generation system
// prompt (0022). Append-only history: a replace revokes the active row and
// inserts a new one; at most one active row per (consumer, prompt name).
// Content is canonical (LF, NFC) and was screened on upload; `screening`
// holds rule ids, spans and screener version — never matched text.
// ----------------------------------------------------------------------------
export const consumerPrompts = pgTable(
  "consumer_prompts",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`uuid_generate_v4()`),
    consumerId: text("consumer_id").notNull(),
    /** Only "generation-system" today (CHECK constraint). */
    promptName: text("prompt_name").notNull(),
    /** "combine" | "replace" (CHECK constraint). */
    mode: text("mode").notNull(),
    content: text("content").notNull(),
    contentSha256: text("content_sha256").notNull(),
    screening: jsonb("screening").notNull(),
    screeningVersion: text("screening_version").notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedBy: text("revoked_by"),
  },
  (table) => ({
    activeUnique: uniqueIndex("consumer_prompts_active_unique")
      .on(table.consumerId, table.promptName)
      .where(sql`revoked_at IS NULL`),
  }),
);
export type ConsumerPromptRow = typeof consumerPrompts.$inferSelect;

// ----------------------------------------------------------------------------
// answer_feedback — one Helpful/Not-Helpful vote per (answer, user). Plain
// answer_id column (NOT a FK to audit_log — that write is best-effort and may
// be absent). Upsert on (answer_id, principal_subject) = last vote wins.
// ----------------------------------------------------------------------------
export const answerFeedback = pgTable(
  "answer_feedback",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`uuid_generate_v4()`),
    answerId: text("answer_id").notNull(),
    /** Asker's AAD oid, derived server-side from the principal; null for admin. */
    principalSubject: text("principal_subject"),
    /** "helpful" | "not_helpful" */
    rating: text("rating").notNull(),
    /** Optional internal note; never sent to any external model. */
    comment: text("comment"),
    /** "web" | "teams" */
    channel: text("channel").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    answerSubjectUnique: uniqueIndex("afb_answer_subject_unique").on(
      table.answerId,
      table.principalSubject,
    ),
    answerIdx: index("afb_answer_idx").on(table.answerId),
  }),
);

export type AnswerFeedback = typeof answerFeedback.$inferSelect;
export type NewAnswerFeedback = typeof answerFeedback.$inferInsert;

// ingest_log — one row per document ingestion attempt, whatever the outcome.
export const ingestLog = pgTable(
  "ingest_log",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`uuid_generate_v4()`),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => sources.id, { onDelete: "cascade" }),
    /** Null when the document was refused before a DB row was created. */
    docId: uuid("doc_id").references(() => documents.id, {
      onDelete: "set null",
    }),
    /** Connector-assigned stable id — lets callers cross-reference the source. */
    externalId: text("external_id").notNull(),
    /** Label NAME at ingest time ("unlabelled" when none); A–D on pre-0026 rows. */
    docClass: text("doc_class").notNull(),
    /** Label id at ingest time, when one was resolved (no FK: audit row). */
    labelId: uuid("label_id"),
    /** "ingested" | "blocked" | "tri-flagged" | "client-screen-flagged" | "failed" */
    action: text("action").notNull(),
    /** Non-null only when action = "blocked". */
    rejectionReason: text("rejection_reason"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    sourceIdx: index("ingest_log_source_idx").on(table.sourceId),
    createdIdx: index("ingest_log_created_idx").on(table.createdAt),
  }),
);

// ---------------------------------------------------------------------------
// Identity → scope mapping
// ---------------------------------------------------------------------------
// Answers: "which sources may this user access?"
//
// access_groups        — named groups (the catalogue)
// access_group_members — user  ↔ group  (who belongs to which group)
// access_group_sources — group ↔ source (which sources a group may read)
//
// resolveSourceIdsForUser (access-scope.ts) joins members to group grants and
// unions direct staff_source_assignments. Soft-delete only (revoked_at) — grant
// history must stay reconstructible for audit; rows are NEVER hard-deleted.
// Renamed from staff_/source_client_assignments by migration 0025; group ids
// stay text so the legacy client ids remained valid group ids.
// ---------------------------------------------------------------------------

export const accessGroups = pgTable(
  "access_groups",
  {
    /** Text, not uuid: backfilled legacy ids are free-form; new ones are uuids. */
    id: text("id")
      .primaryKey()
      .default(sql`(uuid_generate_v4())::text`),
    name: text("name").notNull(),
    description: text("description"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    /** Actor who created the group — audit trail. */
    createdBy: text("created_by").notNull(),
  },
  (table) => ({
    nameUnique: uniqueIndex("access_groups_name_unique").on(table.name),
  }),
);

export const accessGroupMembers = pgTable(
  "access_group_members",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`uuid_generate_v4()`),
    /** IdP userId (opaque string — not a DB FK). */
    userId: text("user_id").notNull(),
    groupId: text("group_id")
      .notNull()
      .references(() => accessGroups.id),
    grantedAt: timestamp("granted_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    /** Actor who granted the membership — audit trail. */
    grantedBy: text("granted_by").notNull(),
    /** Null = active. Set to now() to revoke. Never DELETE. */
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    /** Actor who revoked it; cleared when the membership is re-granted. */
    revokedBy: text("revoked_by"),
  },
  (table) => ({
    userIdx: index("agm_user_idx").on(table.userId),
    groupIdx: index("agm_group_idx").on(table.groupId),
    userGroupUnique: uniqueIndex("agm_user_group_unique").on(
      table.userId,
      table.groupId,
    ),
  }),
);

export const accessGroupSources = pgTable(
  "access_group_sources",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`uuid_generate_v4()`),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => sources.id, { onDelete: "cascade" }),
    groupId: text("group_id")
      .notNull()
      .references(() => accessGroups.id),
    grantedAt: timestamp("granted_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    /** Actor who granted it. Pre-0025 rows read `unattributed:pre-0025`. */
    grantedBy: text("granted_by").notNull(),
    /** Null = active. Set to now() to revoke. Never DELETE. */
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedBy: text("revoked_by"),
  },
  (table) => ({
    sourceIdx: index("ags_source_idx").on(table.sourceId),
    groupIdx: index("ags_group_idx").on(table.groupId),
    // One ACTIVE grant per (group, source); a revoke-then-regrant appends a
    // new row, so the full history is kept.
    activeUnique: uniqueIndex("ags_group_source_active_unique")
      .on(table.groupId, table.sourceId)
      .where(sql`revoked_at IS NULL`),
  }),
);

/**
 * Direct per-source access grants — a user ↔ source pairing that bypasses
 * access groups entirely, for one-off access that does not warrant a group.
 * NOT a nullable-groupId sentinel on accessGroupMembers: that would need a
 * special-cased NULL-match join branch that would grant every "direct" user
 * access to every "direct" source, not a specific per-user-per-source pairing.
 * Soft-delete only (revoked_at), same reconstructibility rule as
 * accessGroupMembers.
 */
export const staffSourceAssignments = pgTable(
  "staff_source_assignments",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`uuid_generate_v4()`),
    /** PropelAuth/IdP userId (opaque string — not a DB FK). */
    userId: text("user_id").notNull(),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => sources.id, { onDelete: "cascade" }),
    grantedAt: timestamp("granted_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    /** userId of the admin who granted access — audit trail. */
    grantedBy: text("granted_by").notNull(),
    /** Null = active. Set to now() to revoke. Never DELETE. */
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (table) => ({
    ssaUserSourceUnique: uniqueIndex("ssa_user_source_unique").on(
      table.userId,
      table.sourceId,
    ),
    // source_id carries an ON DELETE CASCADE FK, so a standalone index here
    // avoids a sequential scan on every source deletion (mirrors
    // ags_source_idx on accessGroupSources). No separate user_id-only index — the
    // composite unique index above already leads with user_id, so lookups
    // by user_id alone use it via leftmost-prefix matching.
    sourceIdx: index("ssa_source_idx").on(table.sourceId),
  }),
);

// ----------------------------------------------------------------------------
// docs_gap_digest_runs — one row per weekly documentation-gap digest tick
// (apps/worker/src/handlers/docs-gap-digest.ts), persisting the exact
// DocsGapDigestSummary aggregate the job already logs so it's queryable and
// admin-visible instead of existing only as a structured log line.
//
// Tier 1 only, deliberately: by_endpoint/by_source_group are small,
// display-only count aggregates -- never raw question text, a hash, or any
// other reversible derivative. Do NOT add a column here that could
// reconstruct what was asked; that is a separate, out-of-scope policy
// decision (see the deployment runbook for the operating tenant).
// ----------------------------------------------------------------------------
/**
 * Structurally mirrors `SourceGroupSummary` in
 * `apps/worker/src/handlers/docs-gap-digest.ts`, redeclared here rather than
 * imported so `@rag/db` doesn't take a dependency on an app package.
 */
export interface DocsGapDigestSourceGroup {
  sourceIds: string[];
  count: number;
  byEndpoint: Record<string, number>;
}

export const docsGapDigestRuns = pgTable("docs_gap_digest_runs", {
  id: uuid("id")
    .primaryKey()
    .default(sql`uuid_generate_v4()`),
  runAt: timestamp("run_at", { withTimezone: true }).notNull().defaultNow(),
  windowSince: timestamp("window_since", { withTimezone: true }).notNull(),
  windowUntil: timestamp("window_until", { withTimezone: true }).notNull(),
  totalWeakEvents: integer("total_weak_events").notNull(),
  /** Keyed by endpoint ("ask" | "search") -> count. */
  byEndpoint: jsonb("by_endpoint")
    .notNull()
    .default({})
    .$type<Record<string, number>>(),
  /** Array of source-id-group summaries -- sourceIds/count/byEndpoint. */
  bySourceGroup: jsonb("by_source_group")
    .notNull()
    .default({})
    .$type<DocsGapDigestSourceGroup[]>(),
});
export type DocsGapDigestRun = typeof docsGapDigestRuns.$inferSelect;
export type NewDocsGapDigestRun = typeof docsGapDigestRuns.$inferInsert;

// ----------------------------------------------------------------------------
// audit_log_shipper_state — single-row watermark for the off-host audit-log
// shipping job (apps/worker/src/handlers/ship-audit-log.ts). A dedicated
// table (not overloading `sources.cursor`) so the shipping watermark's
// lifecycle is independent of any single source's sync state. Boolean-
// sentinel pattern (`id` is always `true`) since this table only ever has
// one row — NOT `uuid_generate_v4()`.
// ----------------------------------------------------------------------------
export const auditLogShipperState = pgTable("audit_log_shipper_state", {
  id: boolean("id").primaryKey().default(true),
  lastShippedAt: timestamp("last_shipped_at", { withTimezone: true }),
});
export type AuditLogShipperState = typeof auditLogShipperState.$inferSelect;

export type AccessGroup = typeof accessGroups.$inferSelect;
export type AccessGroupMember = typeof accessGroupMembers.$inferSelect;
export type AccessGroupSourceGrant = typeof accessGroupSources.$inferSelect;

export type StaffSourceAssignment = typeof staffSourceAssignments.$inferSelect;
export type NewStaffSourceAssignment =
  typeof staffSourceAssignments.$inferInsert;

export type NewIngestLog = typeof ingestLog.$inferInsert;
export type NewPendingUpload = typeof pendingUploads.$inferInsert;
