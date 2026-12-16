import { canManageProtectedTerms } from "@rag/core";
import {
  createProtectedTermList,
  getProtectedTermListHistory,
  importProtectedTerms,
  listProtectedTermLists,
  retireProtectedTermList,
  type ImportProtectedTermsInput,
} from "@rag/services";
import type { CoreDeps } from "@rag/runtime";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";

/**
 * Admin API for protected-term lists (SCREEN_PROVIDER=protected-terms). Thin:
 * gate, validate, call `@rag/services`, map the outcome to a status. The
 * service re-checks authorization; it is the authority.
 *
 *   GET  /admin/protected-term-lists                    ?includeRetired=true
 *   GET  /admin/protected-term-lists/:listId/changes    the list's write history
 *   POST /admin/protected-term-lists                    { name, reason }
 *   POST /admin/protected-term-lists/:listId/import     multipart: file (CSV),
 *                                                       columns, mode, reason
 *   POST /admin/protected-term-lists/:listId/retire     { reason }
 *
 * Reads need an admin principal and return metadata only (never a term; the
 * key fingerprint only to a holder of `canManageProtectedTerms`); writes need
 * that capability. Both gates run as `preValidation`, before input
 * validation and before the handler, so a refused caller's multipart parts
 * are never read (Fastify has already parsed a JSON body by then, but a
 * refusal's response is fixed text and nothing of the body is logged).
 *
 * The import is multipart, not JSON: a malformed JSON body's parse error can
 * quote the body, and this body is a list of protected terms. The CSV is
 * handed to the service as a string and is never logged, stored or echoed.
 */

/** Largest CSV accepted (a name-list export, not a document dump). */
export const MAX_TERM_CSV_BYTES = 10 * 1024 * 1024;

const ListId = z.object({ listId: z.string().uuid() });
const Reason = z.string().trim().min(1).max(2000);
const ListQuery = z.object({
  includeRetired: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
});
const CreateBody = z.strictObject({
  name: z.string().trim().min(1).max(200),
  reason: Reason,
});
const RetireBody = z.strictObject({ reason: Reason });
const ImportFields = z.strictObject({
  /** Comma-separated header names of the columns that hold the terms. */
  columns: z
    .string()
    .transform((v) =>
      v
        .split(",")
        .map((c) => c.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.string().max(200)).min(1).max(20)),
  mode: z.enum(["append", "replace"]),
  reason: Reason,
});

function error(code: string, message: string) {
  return { error: { code, message } };
}

async function forbid(
  request: FastifyRequest,
  reply: FastifyReply,
  why: string,
): Promise<void> {
  request.log.warn(
    { principalKind: request.principal?.kind ?? "unknown" },
    `protected-term route forbidden: ${why}`,
  );
  await reply.code(403).send(error("FORBIDDEN", why));
}

async function requireReader(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  if (request.principal?.kind !== "admin") {
    await forbid(
      request,
      reply,
      "reading protected-term lists requires an admin principal",
    );
  }
}

async function requireWriter(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  if (
    !canManageProtectedTerms(request.principal) ||
    !request.principal?.actor
  ) {
    await forbid(
      request,
      reply,
      "managing protected-term lists requires the protected-terms capability",
    );
  }
}

const NOT_ENABLED = error(
  "CONFLICT",
  "protected-term lists can only be written with SCREEN_PROVIDER=protected-terms " +
    "(the server needs SCREEN_LIST_KEY to hash terms)",
);

class BadUpload extends Error {}

/**
 * Read the multipart import: one `file` part (the CSV, UTF-8) plus the
 * `columns`, `mode` and `reason` fields. Every refusal is a fixed message;
 * none quotes a field or the file.
 */
async function readImport(
  request: FastifyRequest,
): Promise<ImportProtectedTermsInput> {
  const fields: Record<string, string> = {};
  let csv: string | undefined;
  for await (const part of request.parts()) {
    if (part.type === "file") {
      if (part.fieldname !== "file" || csv !== undefined) {
        await part.toBuffer().catch(() => undefined);
        throw new BadUpload("send exactly one CSV in the `file` field");
      }
      const bytes = await part.toBuffer();
      if (part.file.truncated || bytes.byteLength > MAX_TERM_CSV_BYTES) {
        throw new BadUpload(`the CSV exceeds ${MAX_TERM_CSV_BYTES} bytes`);
      }
      try {
        csv = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        throw new BadUpload("the CSV must be UTF-8 text");
      }
    } else if (typeof part.value === "string") {
      fields[part.fieldname] = part.value;
    }
  }
  if (csv === undefined)
    throw new BadUpload("the `file` part (CSV) is missing");
  const parsed = ImportFields.safeParse(fields);
  if (!parsed.success) {
    // Field names only: never the values.
    const bad = [
      ...new Set(parsed.error.issues.map((i) => String(i.path[0] ?? "body"))),
    ];
    throw new BadUpload(
      `invalid or missing field(s): ${bad.join(", ")} ` +
        "(columns: comma-separated header names; mode: append|replace; reason: required)",
    );
  }
  return { csv, ...parsed.data };
}

export async function registerProtectedTermRoutes(
  app: FastifyInstance,
  deps: CoreDeps,
): Promise<void> {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const read = { preValidation: requireReader };
  const write = {
    preValidation: requireWriter,
    config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
  };
  const who = (request: FastifyRequest) => request.principal ?? null;

  typed.get(
    "/admin/protected-term-lists",
    { ...read, schema: { querystring: ListQuery } },
    async (request) => ({
      lists: await listProtectedTermLists(deps, who(request), {
        includeRetired: request.query.includeRetired,
      }),
    }),
  );

  typed.get(
    "/admin/protected-term-lists/:listId/changes",
    { ...read, schema: { params: ListId } },
    async (request, reply) => {
      const out = await getProtectedTermListHistory(
        deps,
        who(request),
        request.params.listId,
      );
      return out.status === "ok"
        ? { list: out.list, changes: out.changes }
        : reply.code(404).send(error("NOT_FOUND", "no such list"));
    },
  );

  typed.post(
    "/admin/protected-term-lists",
    { ...write, schema: { body: CreateBody } },
    async (request, reply) => {
      const out = await createProtectedTermList(
        deps,
        who(request),
        request.body,
      );
      switch (out.status) {
        case "ok":
          return reply.code(201).send(out.list);
        case "conflict":
          return reply
            .code(409)
            .send(
              error(
                "CONFLICT",
                "an active list with that name exists (names are unique, case-insensitively)",
              ),
            );
        case "not_enabled":
          return reply.code(409).send(NOT_ENABLED);
      }
    },
  );

  typed.post(
    "/admin/protected-term-lists/:listId/import",
    { ...write, schema: { params: ListId } },
    async (request, reply) => {
      let input: ImportProtectedTermsInput;
      try {
        input = await readImport(request);
      } catch (err) {
        if (err instanceof BadUpload) {
          return reply.code(400).send(error("VALIDATION_ERROR", err.message));
        }
        throw err;
      }
      const out = await importProtectedTerms(
        deps,
        who(request),
        request.params.listId,
        input,
      );
      switch (out.status) {
        case "ok":
          return {
            list: out.list,
            entries: out.entries,
            dropped: out.dropped,
            added: out.added,
          };
        case "missing_columns":
          // The caller's own column names, never CSV content.
          return reply
            .code(400)
            .send(
              error(
                "VALIDATION_ERROR",
                `the CSV header has no column named: ${out.columns.join(", ")}; nothing was imported`,
              ),
            );
        case "no_terms":
          return reply
            .code(400)
            .send(
              error(
                "VALIDATION_ERROR",
                "no term was read from the named columns (check the header names)",
              ),
            );
        case "too_large":
          return reply
            .code(413)
            .send(error("PAYLOAD_TOO_LARGE", "the CSV holds too many terms"));
        case "not_found":
          return reply.code(404).send(error("NOT_FOUND", "no such list"));
        case "retired":
          return reply
            .code(409)
            .send(error("CONFLICT", "a retired list cannot be changed"));
        case "key_mismatch":
          return reply
            .code(409)
            .send(
              error(
                "CONFLICT",
                "the list was hashed with a different SCREEN_LIST_KEY; re-import it with mode=replace",
              ),
            );
        case "not_enabled":
          return reply.code(409).send(NOT_ENABLED);
      }
    },
  );

  typed.post(
    "/admin/protected-term-lists/:listId/retire",
    { ...write, schema: { params: ListId, body: RetireBody } },
    async (request, reply) => {
      const out = await retireProtectedTermList(
        deps,
        who(request),
        request.params.listId,
        request.body,
      );
      switch (out.status) {
        case "ok":
          return out.list;
        case "not_found":
          return reply.code(404).send(error("NOT_FOUND", "no such list"));
        case "retired":
          return reply
            .code(409)
            .send(error("CONFLICT", "the list is already retired"));
      }
    },
  );
}
