import { and, desc, eq, isNull, sql } from "drizzle-orm";
import type { Db } from "./client.js";
import { consumerPrompts, type ConsumerPromptRow } from "./schema.js";

/**
 * Queries for `consumer_prompts` (migration 0022). Kept out of `queries.ts`,
 * which is grandfathered over the 800-line cap.
 *
 * Every write (replace and revoke) runs in ONE transaction that first takes
 * `pg_advisory_xact_lock(hashtext(consumer_id || ':' || prompt_name))`, so two
 * concurrent writers for the same consumer serialize instead of racing the
 * read-check-write. The partial unique index
 * (`consumer_prompts_active_unique`) is the backstop: if it ever fires, the
 * write maps to `conflict` (HTTP 409) rather than an error.
 */

export const CONSUMER_PROMPT_NAMES = ["generation-system"] as const;
export type ConsumerPromptName = (typeof CONSUMER_PROMPT_NAMES)[number];
export type StoredConsumerPromptMode = "combine" | "replace";

export interface ConsumerPromptRecord {
  id: string;
  consumerId: string;
  promptName: ConsumerPromptName;
  mode: StoredConsumerPromptMode;
  content: string;
  contentSha256: string;
  /** The stored screening report (rule ids, spans, version — no text). */
  screening: unknown;
  screeningVersion: string;
  createdBy: string;
  createdAt: Date;
}

/**
 * A parsed `If-Match` precondition:
 *   - `undefined` — none; the write is unconditional.
 *   - `{ kind: "any" }` (`If-Match: *`) — an active row must exist.
 *   - `{ kind: "ids", ids }` — the active row's id must be one of `ids`.
 */
export type IfMatch = { kind: "any" } | { kind: "ids"; ids: readonly string[] };

/** Whether `precondition` holds for the current active row id. */
export function ifMatchSatisfied(
  precondition: IfMatch | undefined,
  activeId: string | null,
): boolean {
  if (!precondition) return true;
  if (activeId === null) return false;
  return precondition.kind === "any" || precondition.ids.includes(activeId);
}

/**
 * True for a unique violation of the active-row index. Drizzle wraps driver
 * errors, so the SQLSTATE may sit on `err.cause` rather than on `err`.
 */
export function isActivePromptConflict(
  err: unknown,
  constraint = "consumer_prompts_active_unique",
): boolean {
  for (let e: unknown = err, depth = 0; e && depth < 4; depth++) {
    const o = e as { code?: unknown; constraint?: unknown; cause?: unknown };
    if (o.code === "23505") {
      return o.constraint === undefined || o.constraint === constraint;
    }
    e = o.cause;
  }
  return false;
}

/**
 * A content-free replacement for a failed prompt write. Drizzle's query error
 * message embeds the bound params (prompt text, actor) and so does its
 * `cause`, so neither may travel upward: callers log and report what they
 * catch. Only the SQLSTATE (when the driver supplied one) is kept.
 */
export function promptWriteFailure(table: string, err: unknown): Error {
  let code: string | undefined;
  for (let e: unknown = err, depth = 0; e && depth < 4; depth++) {
    const o = e as { code?: unknown; cause?: unknown };
    if (typeof o.code === "string" && /^[0-9A-Z]{5}$/.test(o.code)) {
      code = o.code;
      break;
    }
    e = o.cause;
  }
  return new Error(`${table} write failed${code ? ` (SQLSTATE ${code})` : ""}`);
}

function toRecord(row: ConsumerPromptRow): ConsumerPromptRecord {
  return {
    id: row.id,
    consumerId: row.consumerId,
    promptName: row.promptName as ConsumerPromptName,
    mode: row.mode as StoredConsumerPromptMode,
    content: row.content,
    contentSha256: row.contentSha256,
    screening: row.screening,
    screeningVersion: row.screeningVersion,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
  };
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

async function lockConsumerPrompt(
  tx: Tx,
  consumerId: string,
  promptName: ConsumerPromptName,
): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext(${consumerId}::text || ':' || ${promptName}::text))`,
  );
}

async function activeRow(
  db: Db | Tx,
  consumerId: string,
  promptName: ConsumerPromptName,
): Promise<ConsumerPromptRow | null> {
  const [row] = await db
    .select()
    .from(consumerPrompts)
    .where(
      and(
        eq(consumerPrompts.consumerId, consumerId),
        eq(consumerPrompts.promptName, promptName),
        isNull(consumerPrompts.revokedAt),
      ),
    )
    .orderBy(desc(consumerPrompts.createdAt))
    .limit(1);
  return row ?? null;
}

/** The active prompt for a consumer, or `null` (native prompt applies). */
export async function getActiveConsumerPrompt(
  db: Db,
  consumerId: string,
  promptName: ConsumerPromptName,
): Promise<ConsumerPromptRecord | null> {
  const row = await activeRow(db, consumerId, promptName);
  return row ? toRecord(row) : null;
}

export interface PutConsumerPromptInput {
  consumerId: string;
  promptName: ConsumerPromptName;
  mode: StoredConsumerPromptMode;
  /** Canonical, already-screened content. */
  content: string;
  contentSha256: string;
  screening: unknown;
  screeningVersion: string;
  /** Who is writing (principal `actor`). */
  actor: string;
  ifMatch?: IfMatch;
}

export type PutConsumerPromptResult =
  | { status: "ok"; record: ConsumerPromptRecord; replacedId: string | null }
  | { status: "precondition_failed"; currentId: string | null }
  | { status: "conflict" };

/**
 * Make `input` the active prompt: revoke the current one (if any) and insert
 * the new row, atomically, under the per-consumer advisory lock.
 */
export async function putConsumerPrompt(
  db: Db,
  input: PutConsumerPromptInput,
): Promise<PutConsumerPromptResult> {
  try {
    return await db.transaction(async (tx) => {
      await lockConsumerPrompt(tx, input.consumerId, input.promptName);
      const active = await activeRow(tx, input.consumerId, input.promptName);
      const activeId = active?.id ?? null;
      if (!ifMatchSatisfied(input.ifMatch, activeId)) {
        return { status: "precondition_failed", currentId: activeId } as const;
      }
      if (active) {
        await tx
          .update(consumerPrompts)
          .set({ revokedAt: sql`now()`, revokedBy: input.actor })
          .where(eq(consumerPrompts.id, active.id));
      }
      const [row] = await tx
        .insert(consumerPrompts)
        .values({
          consumerId: input.consumerId,
          promptName: input.promptName,
          mode: input.mode,
          content: input.content,
          contentSha256: input.contentSha256,
          screening: input.screening,
          screeningVersion: input.screeningVersion,
          createdBy: input.actor,
        })
        .returning();
      if (!row) throw new Error("consumer_prompts insert returned no row");
      return { status: "ok", record: toRecord(row), replacedId: activeId };
    });
  } catch (err) {
    if (isActivePromptConflict(err)) return { status: "conflict" };
    throw promptWriteFailure("consumer_prompts", err);
  }
}

export type RevokeConsumerPromptResult =
  | { status: "ok"; id: string }
  | { status: "not_found" }
  | { status: "precondition_failed"; currentId: string | null };

/** Revoke the active prompt, under the same lock and precondition rules. */
export async function revokeConsumerPrompt(
  db: Db,
  input: {
    consumerId: string;
    promptName: ConsumerPromptName;
    actor: string;
    ifMatch?: IfMatch;
  },
): Promise<RevokeConsumerPromptResult> {
  try {
    return await db.transaction(async (tx) => {
      await lockConsumerPrompt(tx, input.consumerId, input.promptName);
      const active = await activeRow(tx, input.consumerId, input.promptName);
      // Nothing active is 404 whatever the precondition says: there is no
      // representation to compare an entity tag against.
      if (!active) return { status: "not_found" } as const;
      if (!ifMatchSatisfied(input.ifMatch, active.id)) {
        return { status: "precondition_failed", currentId: active.id } as const;
      }
      await tx
        .update(consumerPrompts)
        .set({ revokedAt: sql`now()`, revokedBy: input.actor })
        .where(eq(consumerPrompts.id, active.id));
      return { status: "ok", id: active.id } as const;
    });
  } catch (err) {
    throw promptWriteFailure("consumer_prompts", err);
  }
}
