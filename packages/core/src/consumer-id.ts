import { z } from "zod";

/**
 * A `consumerId` names the calling application (the web BFF, the Teams bot, an
 * integration) whose generation prompt may be customized. It comes ONLY from a
 * verified principal — a static `API_PRINCIPALS` entry, an explicit
 * `OIDC_CONSUMER_MAP` entry, or the scope-token signer that verified the token
 * — never from a request body or header.
 *
 * The format excludes `:`, so the prefixes reserved for derived ids (`oidc:`,
 * `scope:`) can never appear in a configured value: they are rejected by
 * construction rather than by a separate check that could drift.
 */
export const CONSUMER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Zod schema for a `consumerId` (route params, config). */
export const consumerIdSchema = z
  .string()
  .regex(CONSUMER_ID_PATTERN, "invalid consumerId");

/**
 * The runtime form used by auth providers: a valid id, or `undefined`. Never
 * throws — providers fail closed, and a malformed value must not turn into an
 * authentication error.
 */
export function normalizeConsumerId(value: unknown): string | undefined {
  return typeof value === "string" && CONSUMER_ID_PATTERN.test(value)
    ? value
    : undefined;
}

/**
 * The startup form used by config parsing: absent → `undefined`; valid → the
 * id; anything else throws, naming the field, so a typo is a boot failure
 * rather than a consumer that silently runs on the native prompt.
 */
export function parseConfiguredConsumerId(
  value: unknown,
  field: string,
): string | undefined {
  if (value === undefined) return undefined;
  const id = normalizeConsumerId(value);
  if (id === undefined) {
    throw new Error(
      `${field}.consumerId must match ${CONSUMER_ID_PATTERN.source} ` +
        `(letters, digits, '.', '_', '-'; no ':' — the oidc:/scope: prefixes are reserved).`,
    );
  }
  return id;
}
