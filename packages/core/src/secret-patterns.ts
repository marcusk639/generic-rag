/**
 * Credential-shaped strings. Single source for two consumers that must agree:
 *
 *   - `scripts/check-secrets.mjs`, the pre-commit secret scan (it imports this
 *     file directly through tsx, so it runs without a build);
 *   - consumer-prompt screening (`prompt-screening.ts`), which refuses a
 *     generation prompt carrying one.
 *
 * Keep this module dependency-free: the pre-commit hook loads it before any
 * package is built.
 */

export interface SecretPattern {
  /** Stable slug; becomes the screening rule id `secret.<id>`. */
  id: string;
  regex: RegExp;
  description: string;
}

export const SECRET_PATTERNS: readonly SecretPattern[] = [
  {
    id: "openrouter-api-key",
    regex: /sk-or-[\w-]{3,}/,
    description: "OpenRouter API key",
  },
  {
    id: "openai-api-key",
    regex: /\bsk-(proj-)?[A-Za-z0-9_-]{20,}/,
    description: "OpenAI API key",
  },
  // localhost is excluded: env.example, apps/web/env.example, and
  // packages/db/drizzle.config.ts legitimately contain dummy
  // rag:rag@localhost URLs for local development. The exclusion requires a
  // host boundary (`:` or `/`) right after localhost/127.0.0.1 so lookalike
  // hosts (e.g. localhost-tunnel.ngrok.io, 127.0.0.1.xip.io) still match.
  {
    id: "database-url-with-credentials",
    regex:
      /postgres(ql)?:\/\/[\w.-]+:[^@\s"']+@(?!localhost[:/]|127\.0\.0\.1[:/])/,
    description: "Database URL with embedded credentials (non-local host)",
  },
  {
    id: "anthropic-api-key",
    regex: /sk-ant-[\w-]{3,}/,
    description: "Anthropic API key",
  },
  {
    id: "aws-access-key",
    regex: /AKIA[0-9A-Z]{16}/,
    description: "AWS access key",
  },
  {
    id: "github-personal-access-token",
    regex: /ghp_[A-Za-z0-9_]{10,}/,
    description: "GitHub personal access token",
  },
  {
    id: "google-api-key",
    regex: /AIza[0-9A-Za-z_-]{35}/,
    description: "Google API key",
  },
  {
    id: "private-key-block",
    regex: /-----BEGIN\s[\w\s]*?PRIVATE\sKEY-----/,
    description: "Private key block",
  },
];

export interface SecretSpan {
  id: string;
  start: number;
  end: number;
}

/** Every occurrence of every secret pattern, as spans into `text`. */
export function findSecretSpans(text: string): SecretSpan[] {
  const spans: SecretSpan[] = [];
  for (const { id, regex } of SECRET_PATTERNS) {
    for (const { start, end } of matchSpans(regex, text)) {
      spans.push({ id, start, end });
    }
  }
  return spans;
}

/**
 * All matches of `regex` in `text`, without touching the caller's regex: a
 * global copy is made so a shared pattern's `lastIndex` never leaks between
 * calls. Zero-length matches advance by one to avoid an infinite loop.
 */
export function matchSpans(
  regex: RegExp,
  text: string,
): { start: number; end: number }[] {
  const flags = regex.flags.includes("g") ? regex.flags : `${regex.flags}g`;
  const re = new RegExp(regex.source, flags);
  const out: { start: number; end: number }[] = [];
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    out.push({ start: m.index, end: m.index + m[0].length });
    if (m[0].length === 0) re.lastIndex += 1;
  }
  return out;
}
