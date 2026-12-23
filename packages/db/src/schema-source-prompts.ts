import { sql } from "drizzle-orm";
import {
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { sources } from "./schema.js";

// ----------------------------------------------------------------------------
// Per-source ("knowledge base") generation prompt (0028). Additive
// instructions only, so there is no mode column. Append-only history: a
// replace revokes the active row and inserts a new one; at most one active row
// per (source, prompt name). `source_id` cascades with the source, so purging
// a source deletes its prompts. `audit_log.source_prompt_id` references this
// table WITHOUT a foreign key: an audit row outlives the reference.
// Content is canonical (LF, NFC) and was screened on upload; `screening`
// holds rule ids, spans and screener version — never matched text.
// Lives outside schema.ts to keep that file under the 800-line cap.
// ----------------------------------------------------------------------------
export const sourcePrompts = pgTable(
  "source_prompts",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`uuid_generate_v4()`),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => sources.id, { onDelete: "cascade" }),
    /** Only "generation-system" today (CHECK constraint). */
    promptName: text("prompt_name").notNull(),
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
    activeUnique: uniqueIndex("source_prompts_active_unique")
      .on(table.sourceId, table.promptName)
      .where(sql`revoked_at IS NULL`),
  }),
);
export type SourcePromptRow = typeof sourcePrompts.$inferSelect;
