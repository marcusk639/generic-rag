import {
  PROMPT_SCREENER_VERSION,
  type PromptScreeningReport,
  type RetrievalResult,
  type SensitivePatternSetName,
} from "@rag/core";
import {
  getActiveConsumerPrompt,
  getActiveSourcePrompts,
  putConsumerPrompt as dbPutConsumerPrompt,
  revokeConsumerPrompt as dbRevokeConsumerPrompt,
  type ConsumerPromptName,
  type ConsumerPromptRecord,
  type IfMatch,
} from "@rag/db";
import {
  composeSystemPrompt,
  PROMPT_BUNDLE_VERSION,
  type ComposedSystemPrompt,
  type ConsumerPromptMode,
  type SourcePromptInput,
} from "@rag/rag";
import type { ServiceDeps } from "./deps.js";
import { ruleIds, screenPromptUpload, sha256 } from "./prompt-upload-screen.js";

/**
 * Per-consumer generation prompts: admin operations (screen, store, revoke)
 * and the runtime resolution `askQuestion` performs once per request.
 *
 * Logging rule for everything here: consumerId, row ids and screening rule
 * ids only — never prompt content and never a span's text.
 */

export const GENERATION_SYSTEM: ConsumerPromptName = "generation-system";

/**
 * Where an answer's system prompt came from, for the audit row only.
 * Every field is null when nothing was handed to the generator.
 */
export interface AnswerProvenance {
  consumerId: string | null;
  /** Null when no consumer prompt applied. */
  consumerPromptId: string | null;
  /**
   * The knowledge-base (source) prompt rows composed, in block order; `[]`
   * when none applied.
   */
  sourcePromptIds: string[] | null;
  systemPromptSha256: string | null;
}

export const NO_MODEL_PROVENANCE: AnswerProvenance = {
  consumerId: null,
  consumerPromptId: null,
  sourcePromptIds: null,
  systemPromptSha256: null,
};

/**
 * Most knowledge-base text one system prompt carries, in code points: three
 * prompts at the upload maximum (MAX_PROMPT_CODE_POINTS, 8000). Bounds the
 * prompt when one answer draws on many sources that each have instructions.
 */
export const MAX_KNOWLEDGE_BASE_PROMPT_CODE_POINTS = 24_000;

export interface ResolvedSystemPrompt {
  systemPrompt: ComposedSystemPrompt;
  provenance: AnswerProvenance;
  /**
   * The context to generate from: the input, minus the passages of any source
   * whose instructions did not fit the budget. A passage is never sent
   * without the instructions of the knowledge base it came from.
   */
  context: RetrievalResult[];
}

/** Each source id once, in the order its first passage appears. */
function sourcesByRelevance(context: readonly RetrievalResult[]): string[] {
  return [...new Set(context.map((r) => r.document.sourceId))];
}

/**
 * The system prompt for one request, read ONCE, after retrieval: the consumer
 * prompt, plus one knowledge-base block for every source the final context
 * draws on that has an active source prompt, most relevant source first. The
 * rows that shape the answer are the rows the audit records. No consumer and
 * no context → native, without a database read. A database error propagates:
 * falling back would silently drop a consumer's or knowledge base's
 * instructions.
 */
export async function resolveSystemPrompt(
  deps: Pick<ServiceDeps, "db" | "logger">,
  consumerId: string | null,
  context: readonly RetrievalResult[],
): Promise<ResolvedSystemPrompt> {
  const sourceIds = sourcesByRelevance(context);
  const [row, sourceRows] = await Promise.all([
    consumerId === null
      ? null
      : getActiveConsumerPrompt(deps.db, consumerId, GENERATION_SYSTEM),
    sourceIds.length === 0
      ? new Map()
      : getActiveSourcePrompts(deps.db, sourceIds, GENERATION_SYSTEM),
  ]);

  const applied: { input: SourcePromptInput; rowId: string }[] = [];
  const dropped: string[] = [];
  let used = 0;
  for (const sourceId of sourceIds) {
    const sourceRow = sourceRows.get(sourceId);
    if (!sourceRow) continue;
    const size = [...sourceRow.content].length;
    if (used + size > MAX_KNOWLEDGE_BASE_PROMPT_CODE_POINTS) {
      dropped.push(sourceId);
      continue;
    }
    used += size;
    applied.push({
      input: { sourceId, content: sourceRow.content },
      rowId: sourceRow.id,
    });
  }
  if (dropped.length > 0) {
    deps.logger.warn(
      {
        marker: "source_prompt.over_budget",
        droppedSourceIds: dropped,
        budget: MAX_KNOWLEDGE_BASE_PROMPT_CODE_POINTS,
      },
      "knowledge-base instructions over budget; dropping those sources' passages",
    );
  }

  const excluded = new Set(dropped);
  const kept = context.filter((r) => !excluded.has(r.document.sourceId));
  if (context.length > 0 && kept.length === 0) {
    // Only reachable with a prompt row over the budget on its own (uploads
    // are capped below it). Recording this as an empty answer would read as
    // a content gap; it is a configuration fault, so the request fails.
    throw new Error(
      "knowledge-base instructions exceed the prompt budget for every retrieved source",
    );
  }
  const systemPrompt = composeSystemPrompt(
    row ? { mode: row.mode, content: row.content } : null,
    applied.map((a) => a.input),
  );
  return {
    systemPrompt,
    provenance: {
      consumerId,
      consumerPromptId: row?.id ?? null,
      sourcePromptIds: applied.map((a) => a.rowId),
      systemPromptSha256: systemPrompt.sha256,
    },
    context: kept,
  };
}

// ---------------------------------------------------------------------------
// Admin operations
// ---------------------------------------------------------------------------

export interface ConsumerPromptUpload {
  mode: ConsumerPromptMode;
  content: string;
}

/** What the admin API returns for a stored or previewed prompt. */
export interface ConsumerPromptView {
  consumerId: string;
  promptName: ConsumerPromptName;
  id: string | null;
  mode: ConsumerPromptMode;
  content: string;
  contentSha256: string;
  screening: PromptScreeningReport;
  createdBy: string | null;
  createdAt: string | null;
  composedSystemPrompt: string;
  composedSystemPromptSha256: string;
  promptBundleVersion: string;
}

function view(
  consumerId: string,
  mode: ConsumerPromptMode,
  content: string,
  screening: PromptScreeningReport,
  stored: Pick<ConsumerPromptRecord, "id" | "createdBy" | "createdAt"> | null,
): ConsumerPromptView {
  const composed = composeSystemPrompt({ mode, content });
  return {
    consumerId,
    promptName: GENERATION_SYSTEM,
    id: stored?.id ?? null,
    mode,
    content,
    contentSha256: sha256(content),
    screening,
    createdBy: stored?.createdBy ?? null,
    createdAt: stored?.createdAt.toISOString() ?? null,
    composedSystemPrompt: composed.text,
    composedSystemPromptSha256: composed.sha256,
    promptBundleVersion: PROMPT_BUNDLE_VERSION,
  };
}

function composes(mode: ConsumerPromptMode, content: string): boolean {
  try {
    composeSystemPrompt({ mode, content });
    return true;
  } catch {
    return false;
  }
}

/** The active prompt, or `null`. */
export async function getConsumerPrompt(
  deps: Pick<ServiceDeps, "db">,
  consumerId: string,
): Promise<ConsumerPromptView | null> {
  const row = await getActiveConsumerPrompt(
    deps.db,
    consumerId,
    GENERATION_SYSTEM,
  );
  if (!row) return null;
  return view(
    consumerId,
    row.mode,
    row.content,
    row.screening as PromptScreeningReport,
    row,
  );
}

export type PreviewResult =
  | { status: "ok"; prompt: ConsumerPromptView }
  | { status: "rejected"; report: PromptScreeningReport };

/** Screen and compose without saving. */
export async function previewConsumerPrompt(
  deps: Pick<ServiceDeps, "logger" | "contentScreen">,
  consumerId: string,
  upload: ConsumerPromptUpload,
  patternSets: readonly SensitivePatternSetName[],
): Promise<PreviewResult> {
  const screened = await screenPromptUpload(
    upload.content,
    patternSets,
    deps.contentScreen,
  );
  if (!screened.ok) {
    deps.logger.info(
      {
        consumerId,
        ruleIds: ruleIds(screened.report),
        marker: "consumer_prompt.preview_rejected",
      },
      "consumer prompt preview rejected by screening",
    );
    return { status: "rejected", report: screened.report };
  }
  return {
    status: "ok",
    prompt: view(
      consumerId,
      upload.mode,
      screened.content,
      screened.report,
      null,
    ),
  };
}

export type PutResult =
  | { status: "ok"; prompt: ConsumerPromptView; replacedId: string | null }
  | { status: "rejected"; report: PromptScreeningReport }
  | { status: "precondition_failed"; currentId: string | null }
  | { status: "conflict" };

/** Screen, then make it the consumer's active prompt. */
export async function putConsumerPrompt(
  deps: Pick<ServiceDeps, "db" | "logger" | "contentScreen">,
  input: {
    consumerId: string;
    upload: ConsumerPromptUpload;
    actor: string;
    ifMatch?: IfMatch;
  },
  patternSets: readonly SensitivePatternSetName[],
): Promise<PutResult> {
  const { consumerId, upload, actor, ifMatch } = input;
  const screened = await screenPromptUpload(
    upload.content,
    patternSets,
    deps.contentScreen,
  );
  if (screened.ok && !composes(upload.mode, screened.content)) {
    // Unreachable while screening and composition share the delimiter rule;
    // kept so a future divergence rejects the upload instead of storing a
    // row that would fail every answer for this consumer.
    deps.logger.error(
      { consumerId, marker: "consumer_prompt.uncomposable" },
      "screened consumer prompt does not compose; refusing to store it",
    );
    return {
      status: "rejected",
      report: { ...screened.report, ok: false },
    };
  }
  if (!screened.ok) {
    deps.logger.warn(
      {
        consumerId,
        ruleIds: ruleIds(screened.report),
        marker: "consumer_prompt.rejected",
      },
      "consumer prompt rejected by screening",
    );
    return { status: "rejected", report: screened.report };
  }
  const result = await dbPutConsumerPrompt(deps.db, {
    consumerId,
    promptName: GENERATION_SYSTEM,
    mode: upload.mode,
    content: screened.content,
    contentSha256: sha256(screened.content),
    screening: screened.report,
    screeningVersion: PROMPT_SCREENER_VERSION,
    actor,
    ...(ifMatch ? { ifMatch } : {}),
  });
  if (result.status !== "ok") {
    deps.logger.warn(
      {
        consumerId,
        status: result.status,
        marker: "consumer_prompt.write_refused",
      },
      "consumer prompt write refused",
    );
    return result;
  }
  deps.logger.info(
    {
      consumerId,
      consumerPromptId: result.record.id,
      replacedId: result.replacedId,
      mode: upload.mode,
      marker: "consumer_prompt.stored",
    },
    "consumer prompt stored",
  );
  return {
    status: "ok",
    prompt: view(
      consumerId,
      upload.mode,
      screened.content,
      screened.report,
      result.record,
    ),
    replacedId: result.replacedId,
  };
}

export type DeleteResult =
  | { status: "ok"; id: string }
  | { status: "not_found" }
  | { status: "precondition_failed"; currentId: string | null };

/** Revoke the active prompt; the consumer falls back to native. */
export async function deleteConsumerPrompt(
  deps: Pick<ServiceDeps, "db" | "logger">,
  input: { consumerId: string; actor: string; ifMatch?: IfMatch },
): Promise<DeleteResult> {
  const result = await dbRevokeConsumerPrompt(deps.db, {
    consumerId: input.consumerId,
    promptName: GENERATION_SYSTEM,
    actor: input.actor,
    ...(input.ifMatch ? { ifMatch: input.ifMatch } : {}),
  });
  deps.logger.info(
    {
      consumerId: input.consumerId,
      status: result.status,
      ...(result.status === "ok" ? { consumerPromptId: result.id } : {}),
      marker: "consumer_prompt.revoke",
    },
    "consumer prompt revoke",
  );
  return result;
}
