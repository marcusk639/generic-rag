import { createHash } from "node:crypto";
import {
  screenConsumerPrompt,
  type ContentScreen,
  type PromptFinding,
  type PromptScreeningReport,
  type SensitivePatternSetName,
} from "@rag/core";

/**
 * Screening shared by consumer and source prompt uploads. Never logs or
 * returns matched text: findings carry rule ids and character spans only.
 */

export type ScreenedUpload =
  | { ok: true; content: string; report: PromptScreeningReport }
  | { ok: false; report: PromptScreeningReport };

export async function screenPromptUpload(
  rawContent: string,
  patternSets: readonly SensitivePatternSetName[],
  contentScreen?: ContentScreen,
): Promise<ScreenedUpload> {
  const { content, report } = screenConsumerPrompt(rawContent, {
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

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function ruleIds(report: PromptScreeningReport): string[] {
  return [...new Set(report.findings.map((f) => f.ruleId))];
}
