import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Db } from "./client.js";
import {
  ifMatchSatisfied,
  isActivePromptConflict,
  promptWriteFailure,
  type ConsumerPromptName,
  type IfMatch,
} from "./consumer-prompts.js";
import {
  sourcePrompts,
  type SourcePromptRow,
} from "./schema-source-prompts.js";

/**
 * Queries for `source_prompts` (migration 0028), mirroring
 * `consumer-prompts.ts`. Every write runs in ONE transaction that first takes
 * `pg_advisory_xact_lock(hashtext('source:' || source_id || ':' || prompt_name))`
 * (the `source:` prefix keeps it apart from consumer lock keys), so concurrent
 * writers for one source serialize. The partial unique index
 * (`source_prompts_active_unique`) is the backstop and maps to `conflict`.
 */

const ACTIVE_CONSTRAINT = "source_prompts_active_unique";

export interface SourcePromptRecord {
  id: string;
  sourceId: string;
  promptName: ConsumerPromptName;
  content: string;
  contentSha256: string;
  /** The stored screening report (rule ids, spans, version — no text). */
  screening: unknown;
  screeningVersion: string;
  createdBy: string;
  createdAt: Date;
}

function toRecord(row: SourcePromptRow): SourcePromptRecord {
  return {
    id: row.id,
    sourceId: row.sourceId,
    promptName: row.promptName as ConsumerPromptName,
    content: row.content,
    contentSha256: row.contentSha256,
    screening: row.screening,
    screeningVersion: row.screeningVersion,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
  };
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

async function lockSourcePrompt(
  tx: Tx,
  sourceId: string,
  promptName: ConsumerPromptName,
): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext('source:' || ${sourceId}::text || ':' || ${promptName}::text))`,
  );
}

async function activeRow(
  db: Db | Tx,
  sourceId: string,
  promptName: ConsumerPromptName,
): Promise<SourcePromptRow | null> {
  const [row] = await db
    .select()
    .from(sourcePrompts)
    .where(
      and(
        eq(sourcePrompts.sourceId, sourceId),
        eq(sourcePrompts.promptName, promptName),
        isNull(sourcePrompts.revokedAt),
      ),
    )
    .orderBy(desc(sourcePrompts.createdAt))
    .limit(1);
  return row ?? null;
}

/** The active prompt for a source, or `null` (no KB instructions apply). */
export async function getActiveSourcePrompt(
  db: Db,
  sourceId: string,
  promptName: ConsumerPromptName,
): Promise<SourcePromptRecord | null> {
  const row = await activeRow(db, sourceId, promptName);
  return row ? toRecord(row) : null;
}

/**
 * The active prompt of each of `sourceIds` that has one, keyed by source id;
 * a source without an active prompt is absent. One query: the partial unique
 * index allows at most one active row per (source, prompt name).
 */
export async function getActiveSourcePrompts(
  db: Db,
  sourceIds: readonly string[],
  promptName: ConsumerPromptName,
): Promise<Map<string, SourcePromptRecord>> {
  const unique = [...new Set(sourceIds)];
  if (unique.length === 0) return new Map();
  const rows = await db
    .select()
    .from(sourcePrompts)
    .where(
      and(
        inArray(sourcePrompts.sourceId, unique),
        eq(sourcePrompts.promptName, promptName),
        isNull(sourcePrompts.revokedAt),
      ),
    );
  return new Map(rows.map((row) => [row.sourceId, toRecord(row)]));
}

export interface PutSourcePromptInput {
  sourceId: string;
  promptName: ConsumerPromptName;
  /** Canonical, already-screened content. */
  content: string;
  contentSha256: string;
  screening: unknown;
  screeningVersion: string;
  /** Who is writing (principal `actor`). */
  actor: string;
  ifMatch?: IfMatch;
}

export type PutSourcePromptResult =
  | { status: "ok"; record: SourcePromptRecord; replacedId: string | null }
  | { status: "precondition_failed"; currentId: string | null }
  | { status: "conflict" };

/**
 * Make `input` the active prompt: revoke the current one (if any) and insert
 * the new row, atomically, under the per-source advisory lock.
 */
export async function putSourcePrompt(
  db: Db,
  input: PutSourcePromptInput,
): Promise<PutSourcePromptResult> {
  try {
    return await db.transaction(async (tx) => {
      await lockSourcePrompt(tx, input.sourceId, input.promptName);
      const active = await activeRow(tx, input.sourceId, input.promptName);
      const activeId = active?.id ?? null;
      if (!ifMatchSatisfied(input.ifMatch, activeId)) {
        return { status: "precondition_failed", currentId: activeId } as const;
      }
      if (active) {
        await tx
          .update(sourcePrompts)
          .set({ revokedAt: sql`now()`, revokedBy: input.actor })
          .where(eq(sourcePrompts.id, active.id));
      }
      const [row] = await tx
        .insert(sourcePrompts)
        .values({
          sourceId: input.sourceId,
          promptName: input.promptName,
          content: input.content,
          contentSha256: input.contentSha256,
          screening: input.screening,
          screeningVersion: input.screeningVersion,
          createdBy: input.actor,
        })
        .returning();
      if (!row) throw new Error("source_prompts insert returned no row");
      return { status: "ok", record: toRecord(row), replacedId: activeId };
    });
  } catch (err) {
    if (isActivePromptConflict(err, ACTIVE_CONSTRAINT)) {
      return { status: "conflict" };
    }
    throw promptWriteFailure("source_prompts", err);
  }
}

export type RevokeSourcePromptResult =
  | { status: "ok"; id: string }
  | { status: "not_found" }
  | { status: "precondition_failed"; currentId: string | null };

/** Revoke the active prompt, under the same lock and precondition rules. */
export async function revokeSourcePrompt(
  db: Db,
  input: {
    sourceId: string;
    promptName: ConsumerPromptName;
    actor: string;
    ifMatch?: IfMatch;
  },
): Promise<RevokeSourcePromptResult> {
  try {
    return await db.transaction(async (tx) => {
      await lockSourcePrompt(tx, input.sourceId, input.promptName);
      const active = await activeRow(tx, input.sourceId, input.promptName);
      // Nothing active is 404 whatever the precondition says.
      if (!active) return { status: "not_found" } as const;
      if (!ifMatchSatisfied(input.ifMatch, active.id)) {
        return { status: "precondition_failed", currentId: active.id } as const;
      }
      await tx
        .update(sourcePrompts)
        .set({ revokedAt: sql`now()`, revokedBy: input.actor })
        .where(eq(sourcePrompts.id, active.id));
      return { status: "ok", id: active.id } as const;
    });
  } catch (err) {
    throw promptWriteFailure("source_prompts", err);
  }
}
