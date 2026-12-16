import { ValidationError } from "./errors.js";

/**
 * Content-screen env handling (SCREEN_*), kept out of config.ts so that file
 * stays under the size cap. `loadConfig` calls these in order:
 * `assertNoDeprecatedScreenEnv` on the raw env, `contentScreenFromEnv` to fill
 * the schema input, then `assertContentScreenConfig` on the parsed result.
 */

export type ScreenProvider =
  "none" | "hashed-list" | "http" | "protected-terms";

/** Providers that hash protected terms with SCREEN_LIST_KEY. */
const KEYED_PROVIDERS: ReadonlySet<ScreenProvider> = new Set([
  "hashed-list",
  "protected-terms",
]);

const MIN_KEY_BYTES = 32;
const HEX = /^(?:[0-9a-f]{2})+$/i;
/** Standard base64 with correct padding (what `openssl rand -base64` prints). */
const BASE64 =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** Strict hex, or canonical padded base64 (re-encodes to exactly `v`). */
function decodeScreenKey(v: string): Buffer | null {
  const b64 = (s: string): Buffer | null => {
    if (s === "") return Buffer.alloc(0);
    if (!BASE64.test(s)) return null;
    const b = Buffer.from(s, "base64");
    return b.toString("base64") === s ? b : null;
  };
  if (v.startsWith("hex:")) {
    const h = v.slice(4);
    return HEX.test(h) ? Buffer.from(h, "hex") : null;
  }
  if (v.startsWith("base64:")) return b64(v.slice(7));
  if (HEX.test(v)) return Buffer.from(v, "hex");
  return b64(v);
}
const MIN_DISTINCT_BYTES = 16;

/**
 * Why SCREEN_LIST_KEY is unusable, or null when it is fine. The same decoding
 * and strength rules as `parseDictionaryKey` in @rag/term-screen (which stays
 * the authority at load time; `packages/runtime/src/content-screen.test.ts`
 * pins that the two agree), checked here so a weak key fails config parsing
 * with the env var's name. Never includes the key.
 */
export function screenKeyProblem(raw: string): string | null {
  const key = decodeScreenKey(raw.trim());
  if (key === null) {
    return "must be hex or base64; generate one with `openssl rand -hex 32` or `openssl rand -base64 32`";
  }
  if (key.length < MIN_KEY_BYTES) {
    return `must decode (hex or base64) to at least ${MIN_KEY_BYTES} bytes; generate one with \`openssl rand -hex 32\``;
  }
  if (new Set(key).size < MIN_DISTINCT_BYTES) {
    return "is not random enough; generate one with `openssl rand -hex 32`";
  }
  return null;
}

/**
 * Env vars replaced by SCREEN_*. Each maps to what replaces it. A deployment
 * that still sets one fails boot: silently ignoring CLASS_SCREEN_DICTIONARY_PATH
 * on upgrade would turn name screening off without anyone noticing.
 */
export const DEPRECATED_SCREEN_ENV: Readonly<Record<string, string>> = {
  CLASS_SCREEN_DICTIONARY_PATH:
    "SCREEN_PROVIDER=hashed-list plus SCREEN_LIST_PATH (same file)",
  CLASS_SCREEN_DICTIONARY_KEY: "SCREEN_LIST_KEY (same key)",
  CLASS_SCREEN_INGEST_MODE: "SCREEN_INGEST_MODE",
};

/** Throws naming every deprecated screen var that is set (non-blank). */
export function assertNoDeprecatedScreenEnv(env: NodeJS.ProcessEnv): void {
  const set = Object.keys(DEPRECATED_SCREEN_ENV).filter(
    (name) => (env[name] ?? "").trim() !== "",
  );
  if (set.length === 0) return;
  const lines = set.map((n) => `${n} -> ${DEPRECATED_SCREEN_ENV[n]}`);
  throw new ValidationError(
    `Removed content-screen env vars are still set: ${lines.join("; ")}. ` +
      "Move each value to its replacement and unset the old name (see " +
      "env.example). Boot is refused so protected-term screening cannot " +
      "silently switch off on upgrade.",
  );
}

/** The raw `contentScreen` schema input, from SCREEN_* env vars. */
export function contentScreenFromEnv(env: NodeJS.ProcessEnv) {
  return {
    provider: (env.SCREEN_PROVIDER || "none") as ScreenProvider,
    listPath: env.SCREEN_LIST_PATH || undefined,
    listKey: env.SCREEN_LIST_KEY || undefined,
    url: env.SCREEN_URL || undefined,
    token: env.SCREEN_TOKEN || undefined,
    timeoutMs: env.SCREEN_TIMEOUT_MS
      ? Number(env.SCREEN_TIMEOUT_MS)
      : undefined,
    ingestMode: (env.SCREEN_INGEST_MODE || "enforce") as "enforce" | "report",
  };
}

/** True for a loopback host, where a bearer token never crosses a network. */
export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return (
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h === "[::1]" ||
    /^127(?:\.\d{1,3}){3}$/.test(h)
  );
}

/**
 * Validate a screening-service endpoint. The URL must be http(s) with a host
 * and no embedded credentials; a bearer token is only ever sent over https,
 * except to a loopback host. Shared by `loadConfig` and the runtime provider,
 * so a hand-built Config cannot skip it.
 */
export function assertScreenEndpoint(
  url: string,
  token: string | undefined,
): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ValidationError("SCREEN_URL must be an absolute http(s) URL");
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.hostname === ""
  ) {
    throw new ValidationError("SCREEN_URL must be an http(s) URL with a host");
  }
  if (parsed.username || parsed.password) {
    throw new ValidationError(
      "SCREEN_URL must not embed credentials; use SCREEN_TOKEN",
    );
  }
  if (
    token &&
    parsed.protocol !== "https:" &&
    !isLoopbackHost(parsed.hostname)
  ) {
    throw new ValidationError(
      "SCREEN_TOKEN is only sent over https: SCREEN_URL must be https:// " +
        "(plain http is accepted only for a loopback host such as localhost)",
    );
  }
  return parsed;
}

export interface ContentScreenSettings {
  provider: ScreenProvider;
  listPath?: string;
  listKey?: string;
  url?: string;
  token?: string;
  ingestMode: "enforce" | "report";
}

/**
 * Cross-field rules. Every half-configured combination throws: a list path
 * with the provider left at `none`, or a URL with the provider at
 * `hashed-list`, would otherwise boot with names quietly unscreened.
 */
export function assertContentScreenConfig(
  cs: ContentScreenSettings | undefined,
  complianceMode: "none" | "strict",
): void {
  const provider = cs?.provider ?? "none";
  if (provider === "hashed-list" && !(cs?.listPath && cs.listKey)) {
    throw new ValidationError(
      "SCREEN_PROVIDER=hashed-list requires SCREEN_LIST_PATH and SCREEN_LIST_KEY " +
        "(protected-term screening needs both the hashed list and its key).",
    );
  }
  if (provider === "protected-terms" && !cs?.listKey) {
    throw new ValidationError(
      "SCREEN_PROVIDER=protected-terms requires SCREEN_LIST_KEY (the key the " +
        "database term lists are hashed with).",
    );
  }
  if (provider !== "hashed-list" && cs?.listPath) {
    throw new ValidationError(
      `SCREEN_LIST_PATH is set but SCREEN_PROVIDER=${provider}: ` +
        "set SCREEN_PROVIDER=hashed-list to use the list file, or unset it.",
    );
  }
  if (!KEYED_PROVIDERS.has(provider) && cs?.listKey) {
    throw new ValidationError(
      `SCREEN_LIST_KEY is set but SCREEN_PROVIDER=${provider}: set ` +
        "SCREEN_PROVIDER=hashed-list or protected-terms to use it, or unset it.",
    );
  }
  if (provider === "http") {
    if (!cs?.url) {
      throw new ValidationError("SCREEN_PROVIDER=http requires SCREEN_URL.");
    }
    assertScreenEndpoint(cs.url, cs.token);
  } else if (cs?.url || cs?.token) {
    throw new ValidationError(
      `SCREEN_URL/SCREEN_TOKEN are set but SCREEN_PROVIDER=${provider}: ` +
        "set SCREEN_PROVIDER=http to use the service, or unset them.",
    );
  }
  if (complianceMode !== "strict") return;
  if (cs?.ingestMode === "report") {
    throw new ValidationError(
      "COMPLIANCE_MODE=strict refuses SCREEN_INGEST_MODE=report: report " +
        "mode indexes documents that contain protected terms. Measure false " +
        "positives on a non-strict deployment, then run strict with enforce.",
    );
  }
  if (provider === "none") {
    throw new ValidationError(
      "COMPLIANCE_MODE=strict refuses SCREEN_PROVIDER=none: without a " +
        "protected-term provider the content screen checks identifiers only. " +
        "Set SCREEN_PROVIDER=hashed-list (build the list with " +
        "`term-screen-build-list`), protected-terms (lists in the database) " +
        "or http (see env.example).",
    );
  }
}
