import { z } from "zod";
import {
  StorageOperationStatus,
  StorageWriteMode,
} from "@microsoft/agents-hosting";
import type {
  StorageV2,
  StorageWriteOptions,
  TurnContext,
} from "@microsoft/agents-hosting";
import { MAX_HISTORY_TURN_CHARS } from "@rag/core";
import type { HistoryTurn } from "./rag-client.js";
import type { Logger } from "./logger.js";

/**
 * Conversation history for follow-up questions (decision B0: ephemeral).
 * Losing it degrades the bot to single-turn answers, never to wrong ones.
 *
 * Keyed per (channel, conversation, user): one user's conversation is never
 * fed into another user's retrieval, even in a shared channel.
 *
 * `HISTORY_STORED_TURNS` bounds storage growth; `HISTORY_FORWARDED_TURNS` is
 * the API's request bound (@rag/core MAX_HISTORY_TURNS). How many turns the
 * rewrite actually uses is decided server-side by the condenser.
 */
export const HISTORY_STORED_TURNS = 20;
export const HISTORY_FORWARDED_TURNS = 12;

/** Retries after the first attempt when another replica (or another turn on
 * this one) wrote the same history between our read and our write. */
export const HISTORY_WRITE_RETRIES = 3;

const TRUNCATION_MARK = "…";

/**
 * The API rejects any history turn over `MAX_HISTORY_TURN_CHARS`, so one long
 * answer would fail every follow-up that forwards it. Applied when storing and
 * when reading, so over-long entries already in state are harmless too.
 */
export function clampTurn(turn: HistoryTurn): HistoryTurn {
  if (turn.content.length <= MAX_HISTORY_TURN_CHARS) return turn;
  // Never leave half of a surrogate pair before the mark.
  const kept = turn.content
    .slice(0, MAX_HISTORY_TURN_CHARS - TRUNCATION_MARK.length)
    .replace(/[\uD800-\uDBFF]$/, "");
  return { ...turn, content: kept + TRUNCATION_MARK };
}

export function historyKey(context: TurnContext): string | null {
  const channelId = context.activity.channelId;
  const conversationId = context.activity.conversation?.id;
  const userId = context.activity.from?.id;
  if (!channelId || !conversationId || !userId) return null;
  return `teams-bot/history/${channelId}/${conversationId}/${userId}`;
}

// The stored value comes back from Blob storage: validate it, never trust it.
const storedHistory = z.object({
  turns: z.array(
    z.object({
      role: z.enum(["user", "assistant"]),
      content: z.string(),
    }),
  ),
});

interface Snapshot {
  turns: HistoryTurn[];
  /** The write condition that makes the next write lose to a concurrent one. */
  condition: StorageWriteOptions;
}

/**
 * Per-user history over the shared `StorageV2` (production: `BlobsStorageV2`,
 * which every replica uses). Appends are optimistic: read with its version,
 * write with that version as the expected one (or create-only when there was
 * none), and on a conflict re-read and try again, up to
 * `HISTORY_WRITE_RETRIES` times. Failures are logged and swallowed: they cost
 * a follow-up its context, nothing else.
 */
export class ConversationHistory {
  constructor(
    private readonly storage: StorageV2,
    private readonly logger: Logger,
  ) {}

  async read(key: string): Promise<HistoryTurn[]> {
    try {
      return (await this.snapshot(key)).turns;
    } catch (error) {
      this.logger.error(
        { err: error },
        "KbAgent: failed to read conversation history",
      );
      return [];
    }
  }

  async append(key: string, exchange: HistoryTurn[]): Promise<void> {
    try {
      for (let attempt = 0; attempt <= HISTORY_WRITE_RETRIES; attempt += 1) {
        const { turns, condition } = await this.snapshot(key);
        const next = [...turns, ...exchange.map(clampTurn)].slice(
          -HISTORY_STORED_TURNS,
        );
        const result = (
          await this.storage.write({ [key]: { turns: next } }, condition)
        )[key];
        if (result?.status === StorageOperationStatus.Succeeded) return;
        if (
          result?.status !== StorageOperationStatus.ConditionNotMet &&
          result?.status !== StorageOperationStatus.Conflict
        ) {
          throw new Error(`unexpected history write status ${result?.status}`);
        }
      }
      this.logger.warn(
        { retries: HISTORY_WRITE_RETRIES },
        "KbAgent: conversation history kept conflicting; this exchange is not stored",
      );
    } catch (error) {
      this.logger.error(
        { err: error },
        "KbAgent: failed to store conversation history",
      );
    }
  }

  private async snapshot(key: string): Promise<Snapshot> {
    const result = (await this.storage.read([key]))[key];
    if (result?.status !== StorageOperationStatus.Succeeded) {
      return { turns: [], condition: { mode: StorageWriteMode.CreateOnly } };
    }
    const parsed = storedHistory.safeParse(result.value);
    const turns = parsed.success ? parsed.data.turns.map(clampTurn) : [];
    // Every StorageV2 provider the bot uses returns a version; without one
    // there is nothing to condition on, so the write is a plain upsert.
    const condition: StorageWriteOptions = result.version
      ? { expectedVersion: result.version }
      : {};
    return { turns, condition };
  }
}
