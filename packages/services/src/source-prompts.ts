import {
  isSourceAllowed,
  PROMPT_SCREENER_VERSION,
  type AuthorizationScope,
  type PromptScreeningReport,
  type SensitivePatternSetName,
} from "@rag/core";
import {
  getActiveSourcePrompt,
  getSource,
  putSourcePrompt as dbPutSourcePrompt,
  revokeSourcePrompt as dbRevokeSourcePrompt,
  type ConsumerPromptName,
  type IfMatch,
  type SourcePromptRecord,
} from "@rag/db";
import { composeSystemPrompt, PROMPT_BUNDLE_VERSION } from "@rag/rag";
import { GENERATION_SYSTEM, type DeleteResult } from "./consumer-prompts.js";
import type { ServiceDeps } from "./deps.js";
import { ruleIds, screenPromptUpload, sha256 } from "./prompt-upload-screen.js";

/**
 * Per-source ("knowledge base") generation prompts: admin operations (screen,
 * store, revoke). Additive only; ask-time resolution lives elsewhere.
 *
 * Logging rule for everything here: sourceId, row ids and screening rule ids
 * only — never prompt content and never a span's text.
 */

export interface SourcePromptUpload {
  content: string;
}

/** What the admin API returns for a stored or previewed source prompt. */
export interface SourcePromptView {
  sourceId: string;
  promptName: ConsumerPromptName;
  id: string | null;
  content: string;
  contentSha256: string;
  screening: PromptScreeningReport;
  createdBy: string | null;
  createdAt: string | null;
  /** The source-only composition: shows what this KB's prompt adds. */
  composedSystemPrompt: string;
  composedSystemPromptSha256: string;
  promptBundleVersion: string;
}

function view(
  sourceId: string,
  content: string,
  screening: PromptScreeningReport,
  stored: Pick<SourcePromptRecord, "id" | "createdBy" | "createdAt"> | null,
): SourcePromptView {
  const composed = composeSystemPrompt(null, { content });
  return {
    sourceId,
    promptName: GENERATION_SYSTEM,
    id: stored?.id ?? null,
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

function composes(content: string): boolean {
  try {
    composeSystemPrompt(null, { content });
    return true;
  } catch {
    return false;
  }
}

/** The active prompt, or `null` (also `null` for an unknown source). */
export async function getSourcePrompt(
  deps: Pick<ServiceDeps, "db">,
  sourceId: string,
): Promise<SourcePromptView | null> {
  const row = await getActiveSourcePrompt(deps.db, sourceId, GENERATION_SYSTEM);
  if (!row) return null;
  return view(
    sourceId,
    row.content,
    row.screening as PromptScreeningReport,
    row,
  );
}

export type SourcePreviewResult =
  | { status: "ok"; prompt: SourcePromptView }
  | { status: "rejected"; report: PromptScreeningReport }
  | { status: "source_not_found" };

/** Screen and compose without saving. */
export async function previewSourcePrompt(
  deps: Pick<ServiceDeps, "db" | "logger" | "contentScreen">,
  sourceId: string,
  upload: SourcePromptUpload,
  patternSets: readonly SensitivePatternSetName[],
): Promise<SourcePreviewResult> {
  if (!(await getSource(deps.db, sourceId))) {
    return { status: "source_not_found" };
  }
  const screened = await screenPromptUpload(
    upload.content,
    patternSets,
    deps.contentScreen,
  );
  if (!screened.ok) {
    deps.logger.info(
      {
        sourceId,
        ruleIds: ruleIds(screened.report),
        marker: "source_prompt.preview_rejected",
      },
      "source prompt preview rejected by screening",
    );
    return { status: "rejected", report: screened.report };
  }
  return {
    status: "ok",
    prompt: view(sourceId, screened.content, screened.report, null),
  };
}

export type SourcePutResult =
  | { status: "ok"; prompt: SourcePromptView; replacedId: string | null }
  | { status: "rejected"; report: PromptScreeningReport }
  | { status: "precondition_failed"; currentId: string | null }
  | { status: "conflict" }
  | { status: "source_not_found" };

/** Screen, then make it the source's active prompt. */
export async function putSourcePrompt(
  deps: Pick<ServiceDeps, "db" | "logger" | "contentScreen">,
  input: {
    sourceId: string;
    upload: SourcePromptUpload;
    actor: string;
    ifMatch?: IfMatch;
  },
  patternSets: readonly SensitivePatternSetName[],
): Promise<SourcePutResult> {
  const { sourceId, upload, actor, ifMatch } = input;
  if (!(await getSource(deps.db, sourceId))) {
    return { status: "source_not_found" };
  }
  const screened = await screenPromptUpload(
    upload.content,
    patternSets,
    deps.contentScreen,
  );
  if (!screened.ok) {
    deps.logger.warn(
      {
        sourceId,
        ruleIds: ruleIds(screened.report),
        marker: "source_prompt.rejected",
      },
      "source prompt rejected by screening",
    );
    return { status: "rejected", report: screened.report };
  }
  if (!composes(screened.content)) {
    // Unreachable while screening and composition share the delimiter rule;
    // kept so a future divergence rejects the upload instead of storing a
    // row that would fail every answer for this source.
    deps.logger.error(
      { sourceId, marker: "source_prompt.uncomposable" },
      "screened source prompt does not compose; refusing to store it",
    );
    return { status: "rejected", report: { ...screened.report, ok: false } };
  }
  const result = await dbPutSourcePrompt(deps.db, {
    sourceId,
    promptName: GENERATION_SYSTEM,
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
        sourceId,
        status: result.status,
        marker: "source_prompt.write_refused",
      },
      "source prompt write refused",
    );
    return result;
  }
  deps.logger.info(
    {
      sourceId,
      sourcePromptId: result.record.id,
      replacedId: result.replacedId,
      marker: "source_prompt.stored",
    },
    "source prompt stored",
  );
  return {
    status: "ok",
    prompt: view(sourceId, screened.content, screened.report, result.record),
    replacedId: result.replacedId,
  };
}

/** Revoke the active prompt; the source's answers fall back to no KB block. */
export async function deleteSourcePrompt(
  deps: Pick<ServiceDeps, "db" | "logger">,
  input: { sourceId: string; actor: string; ifMatch?: IfMatch },
): Promise<DeleteResult> {
  const result = await dbRevokeSourcePrompt(deps.db, {
    sourceId: input.sourceId,
    promptName: GENERATION_SYSTEM,
    actor: input.actor,
    ...(input.ifMatch ? { ifMatch: input.ifMatch } : {}),
  });
  deps.logger.info(
    {
      sourceId: input.sourceId,
      status: result.status,
      ...(result.status === "ok" ? { sourcePromptId: result.id } : {}),
      marker: "source_prompt.revoke",
    },
    "source prompt revoke",
  );
  return result;
}

/**
 * The one source whose prompt applies to an ask, or null. Applies only when
 * the caller's `sourceIds` deduplicate to exactly one id AND the scope allows
 * it, so naming a source the caller can't see never pulls its instructions.
 */
export function promptSourceId(
  sourceIds: readonly string[] | undefined,
  scope: AuthorizationScope,
): string | null {
  const unique = new Set(sourceIds ?? []);
  if (unique.size !== 1) return null;
  const [id] = unique as Set<string>;
  return id !== undefined && isSourceAllowed(scope, id) ? id : null;
}
