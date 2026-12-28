import { parseConfiguredConsumerId } from "./consumer-id.js";
import type { InternalScopeSigner } from "./internal-scope-auth.js";

/**
 * Env parsing for the consumer-identity settings. Split from `config.ts` to
 * keep that file under the size cap; every function here fails LOUD at
 * startup, because a security mapping that silently parses to "nothing" turns
 * every consumer into the native prompt with no signal.
 */

/**
 * `OIDC_CONSUMER_MAP`: a JSON object `{ "<azp or appid>": "<consumerId>" }`.
 * Absent/blank → `undefined`.
 */
export function parseOidcConsumerMap(
  raw: string | undefined,
): Record<string, string> | undefined {
  if (!raw || raw.trim().length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `OIDC_CONSUMER_MAP is not valid JSON: ${(err as Error).message}. ` +
        `Expected a JSON object of {"<client id>": "<consumerId>"}.`,
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(
      `OIDC_CONSUMER_MAP must be a JSON object of {"<client id>": "<consumerId>"}.`,
    );
  }
  const out: Record<string, string> = Object.create(null) as Record<
    string,
    string
  >;
  for (const [clientId, value] of Object.entries(parsed)) {
    const field = `OIDC_CONSUMER_MAP[${JSON.stringify(clientId)}]`;
    if (typeof value !== "string") {
      throw new Error(`${field}.consumerId must be a string.`);
    }
    out[clientId] = parseConfiguredConsumerId(value, field) as string;
  }
  return { ...out };
}

/**
 * `CONSUMER_KNOWLEDGE_BASES`: a JSON object
 * `{ "<consumerId>": ["<sourceId>", ...] }`. Each consumer (an agent or app)
 * answers only from its listed sources, intersected with what its caller may
 * read. An empty list reads nothing. Absent/blank → `{}` (no consumer is
 * narrowed).
 */
export function parseConsumerKnowledgeBases(
  raw: string | undefined,
): Record<string, string[]> {
  if (!raw || raw.trim().length === 0) return {};
  const shape = `Expected a JSON object of {"<consumerId>": ["<sourceId>", ...]}.`;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `CONSUMER_KNOWLEDGE_BASES is not valid JSON: ${(err as Error).message}. ${shape}`,
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`CONSUMER_KNOWLEDGE_BASES must be a JSON object. ${shape}`);
  }
  const out: Record<string, string[]> = Object.create(null) as Record<
    string,
    string[]
  >;
  for (const [key, value] of Object.entries(parsed)) {
    const field = `CONSUMER_KNOWLEDGE_BASES[${JSON.stringify(key)}]`;
    const consumerId = parseConfiguredConsumerId(key, field) as string;
    if (
      !Array.isArray(value) ||
      !value.every((v) => typeof v === "string" && v.trim().length > 0)
    ) {
      throw new Error(
        `${field} must be an array of source ids (non-empty strings).`,
      );
    }
    out[consumerId] = [...new Set(value as string[])];
  }
  return { ...out };
}

/**
 * Every `CONSUMER_KNOWLEDGE_BASES` key must be a configured consumer. A
 * knowledge base only narrows, so a mistyped key would match no caller and
 * leave the real consumer unnarrowed with no signal.
 */
export function assertKnowledgeBaseConsumers(
  knowledgeBases: Record<string, readonly string[]>,
  configured: Iterable<string | undefined>,
): void {
  const known = new Set(configured);
  const unknown = Object.keys(knowledgeBases).filter((id) => !known.has(id));
  if (unknown.length > 0) {
    throw new Error(
      `CONSUMER_KNOWLEDGE_BASES: ${unknown.map((id) => JSON.stringify(id)).join(", ")} ` +
        `names no configured consumer. Each key must be a consumerId from ` +
        `OIDC_CONSUMER_MAP, API_PRINCIPALS or INTERNAL_SCOPE_JWT_SECRETS.`,
    );
  }
}

/**
 * A claim-value list: a JSON array of strings, or a comma-separated list.
 * Absent/blank → `undefined`.
 */
export function parseClaimList(
  raw: string | undefined,
  name: string,
): string[] | undefined {
  if (!raw || raw.trim().length === 0) return undefined;
  const trimmed = raw.trim();
  if (trimmed.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      throw new Error(
        `${name} looks like JSON but is invalid: ${(err as Error).message}. ` +
          `Use a JSON array of strings or a comma-separated list.`,
      );
    }
    if (!Array.isArray(parsed) || !parsed.every((v) => typeof v === "string")) {
      throw new Error(`${name} must be a JSON array of strings.`);
    }
    return parsed;
  }
  return trimmed
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * `INTERNAL_SCOPE_JWT_SECRETS`. Three accepted forms:
 *
 *   - legacy: one secret, or a comma-separated list (no consumer binding);
 *   - legacy JSON: `["<secret>", …]`;
 *   - per signer: `[{ "consumerId": "web", "secret": "<secret>" }, …]`,
 *     freely mixed with plain strings in the same array.
 *
 * Length is validated by the config schema; this checks shape, consumer ids,
 * and that one secret is not bound to two different consumers (which would
 * make the bound consumer depend on array order).
 */
export function parseInternalScopeSigners(
  raw: string,
): (string | InternalScopeSigner)[] {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("[")) {
    return trimmed
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error(
      "INTERNAL_SCOPE_JWT_SECRETS: Expected a JSON array of strings or {consumerId, secret} objects (value starts with '[') but failed to parse as JSON",
    );
  }
  if (!Array.isArray(parsed)) {
    throw new Error("INTERNAL_SCOPE_JWT_SECRETS must be a JSON array");
  }
  const signers = parsed.map((entry, i) => parseSigner(entry, i));
  const bound = new Map<string, string | undefined>();
  signers.forEach((signer, i) => {
    const { secret, consumerId } =
      typeof signer === "string"
        ? { secret: signer, consumerId: undefined }
        : signer;
    if (bound.has(secret) && bound.get(secret) !== consumerId) {
      throw new Error(
        `INTERNAL_SCOPE_JWT_SECRETS[${i}]: duplicate secret bound to a different consumer.`,
      );
    }
    bound.set(secret, consumerId);
  });
  return signers;
}

function parseSigner(entry: unknown, i: number): string | InternalScopeSigner {
  const field = `INTERNAL_SCOPE_JWT_SECRETS[${i}]`;
  if (typeof entry === "string") {
    const s = entry.trim();
    if (!s) throw new Error(`${field} must not be empty.`);
    return s;
  }
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    throw new Error(`${field} must be a string or {consumerId, secret}.`);
  }
  const e = entry as Record<string, unknown>;
  const unknownKeys = Object.keys(e).filter(
    (k) => k !== "secret" && k !== "consumerId",
  );
  if (unknownKeys.length > 0) {
    throw new Error(
      `${field} has unknown key(s): ${unknownKeys.join(", ")} — expected {consumerId, secret}.`,
    );
  }
  if (typeof e.secret !== "string" || e.secret.trim() === "") {
    throw new Error(`${field}.secret must be a non-empty string.`);
  }
  const consumerId = parseConfiguredConsumerId(e.consumerId, field);
  return {
    secret: e.secret.trim(),
    ...(consumerId !== undefined ? { consumerId } : {}),
  };
}
