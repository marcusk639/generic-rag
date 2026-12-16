import { createHash } from "node:crypto";
import {
  PROMPT_SCREENER_VERSION,
  screenConsumerPrompt,
  type ContentScreen,
  type PromptFinding,
  type PromptScreeningReport,
  type SensitivePatternSetName,
} from "@rag/core";
import {
  getActiveConsumerPrompt,
  putConsumerPrompt as dbPutConsumerPrompt,
  revokeConsumerPrompt as dbRevokeConsumerPrompt,
  type ConsumerPromptName,
  type ConsumerPromptRecord,
  type IfMatch,
} from "@rag/db";
import {
  composeSystemPrompt,
  NATIVE_SYSTEM_PROMPT,
  PROMPT_BUNDLE_VERSION,
  type ComposedSystemPrompt,
  type ConsumerPromptMode,
} from "@rag/rag";
import type { ServiceDeps } from "./deps.js";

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
 * All three fields are null when nothing was handed to the generator.
 */
export interface AnswerProvenance {
  consumerId: string | null;
  /** Null when the native prompt was used. */
  consumerPromptId: string | null;
  systemPromptSha256: string | null;
}

export const NO_MODEL_PROVENANCE: AnswerProvenance = {
  consumerId: null,
  consumerPromptId: null,
  systemPromptSha256: null,
};

export interface ResolvedSystemPrompt {
  systemPrompt: ComposedSystemPrompt;
  provenance: AnswerProvenance;
}

/**
 * The system prompt for one request. Read ONCE, before retrieval, so the row
 * that shapes the answer is the row the audit records. No consumer → native,
 * without a database read. A database error propagates: falling back to the
 * native prompt would silently drop a consumer's instructions.
 */
export async function resolveSystemPrompt(
  deps: Pick<ServiceDeps, "db">,
  consumerId: string | null,
): Promise<ResolvedSystemPrompt> {
  const row =
    consumerId === null
      ? null
      : await getActiveConsumerPrompt(deps.db, consumerId, GENERATION_SYSTEM);
  const systemPrompt = row
    ? composeSystemPrompt({ mode: row.mode, content: row.content })
    : NATIVE_SYSTEM_PROMPT;
  return {
    systemPrompt,
    provenance: {
      consumerId,
      consumerPromptId: row?.id ?? null,
      systemPromptSha256: systemPrompt.sha256,
    },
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

export type ScreenedUpload =
  | { ok: true; content: string; report: PromptScreeningReport }
  | { ok: false; report: PromptScreeningReport };

async function screen(
  upload: ConsumerPromptUpload,
  patternSets: readonly SensitivePatternSetName[],
  contentScreen?: ContentScreen,
): Promise<ScreenedUpload> {
  const { content, report } = screenConsumerPrompt(upload.content, {
    patternSets,
  });
  // The generation pre-flight hard-blocks any protected term or identifier
  // in the composed system prompt, so a prompt that carries one must be
  // refused here, at upload, rather than stored and then failing every answer
  // for this consumer. Spans only; the screen never returns matched text. A
  // hit without a character span (`screen-failed`) covers the whole prompt.
  const hits = contentScreen ? await contentScreen.screen(content) : [];
  const clientFindings: PromptFinding[] = hits.map((h) => {
    const m = /^chars:(\d+)-(\d+)$/.exec(h.locator);
    return {
      ruleId: `client-screen.${h.category}`,
      category: "sensitive-data",
      span: m
        ? { start: Number(m[1]), end: Number(m[2]) }
        : { start: 0, end: content.length },
    };
  });
  const merged: PromptScreeningReport =
    clientFindings.length === 0
      ? report
      : {
          ...report,
          ok: false,
          findings: [...report.findings, ...clientFindings],
        };
  return merged.ok
    ? { ok: true, content, report: merged }
    : { ok: false, report: merged };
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

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function ruleIds(report: PromptScreeningReport): string[] {
  return [...new Set(report.findings.map((f) => f.ruleId))];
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
  const screened = await screen(upload, patternSets, deps.contentScreen);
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
  const screened = await screen(upload, patternSets, deps.contentScreen);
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
