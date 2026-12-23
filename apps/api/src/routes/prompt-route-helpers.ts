import type { IfMatch } from "@rag/db";
import type { FastifyReply, FastifyRequest } from "fastify";

/**
 * Helpers shared by the consumer-prompt and source-prompt admin routes: the
 * error envelope, the actor label, and the ETag / If-Match plumbing. `noun`
 * names the prompt kind in client-facing messages ("consumer prompt",
 * "source prompt"); it never carries prompt content.
 */

export function error(code: string, message: string, extra: object = {}) {
  return { error: { code, message, ...extra } };
}

/** The acting principal's actor label; the route's gate guarantees it exists. */
export function actorOf(request: FastifyRequest): string {
  return request.principal?.actor ?? "unknown";
}

export const etag = (id: string) => `"${id}"`;

/**
 * Parse `If-Match` (RFC 9110 §13.1.1). `*` → any current row; otherwise a
 * list of strong entity tags. Weak tags never match under the strong
 * comparison If-Match requires, so they are dropped — an `If-Match` carrying
 * only weak tags therefore fails rather than being ignored.
 */
export function parseIfMatch(header: string | undefined): IfMatch | undefined {
  if (header === undefined) return undefined;
  const parts = header.split(",").map((p) => p.trim());
  if (parts.includes("*")) return { kind: "any" };
  const ids = parts
    .map((p) => /^"([^"]*)"$/.exec(p)?.[1])
    .filter((id): id is string => id !== undefined && id.length > 0);
  return { kind: "ids", ids };
}

export function preconditionFailed(
  reply: FastifyReply,
  currentId: string | null,
  noun = "consumer prompt",
) {
  if (currentId) void reply.header("etag", etag(currentId));
  return reply
    .code(412)
    .send(
      error(
        "PRECONDITION_FAILED",
        `If-Match does not match the active ${noun}`,
      ),
    );
}

export function rejected(
  reply: FastifyReply,
  report: unknown,
  noun = "consumer prompt",
) {
  return reply
    .code(422)
    .send(
      error("PROMPT_REJECTED", `${noun} rejected by screening`, { report }),
    );
}
