/** Values written during one run; scrubbed from errors before they leave. */
export type Redactions = Set<string>;

function scrub(text: string, secrets: Redactions): string {
  let out = text;
  for (const v of secrets) {
    if (v.length >= 8) out = out.split(v).join("***");
  }
  return out;
}

/**
 * Scrubs every value in `secrets` (8+ characters) from an Error's message and
 * stack, and from the `stderr` and `args` that `TfError` and `AzError` carry,
 * in place. Anything that is not an Error is returned unchanged.
 */
export function redact(e: unknown, secrets: Redactions): unknown {
  if (!(e instanceof Error)) return e;
  e.message = scrub(e.message, secrets);
  if (e.stack !== undefined) e.stack = scrub(e.stack, secrets);
  // `stderr` and `args` are readonly on the error classes; rewrite them in place.
  const extra = e as unknown as { stderr?: unknown; args?: unknown };
  if (typeof extra.stderr === "string") {
    extra.stderr = scrub(extra.stderr, secrets);
  }
  if (Array.isArray(extra.args)) {
    extra.args = extra.args.map((a: unknown) =>
      typeof a === "string" ? scrub(a, secrets) : a,
    );
  }
  return e;
}
