import { SourceKind, ValidationError } from "@rag/core";
import {
  createSource,
  getSource,
  listPublicSources,
  purgeSource,
  setPermissionEnforcement,
  stageUpload,
  triggerSync,
  type StagedFile,
} from "@rag/services";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import type { CoreDeps } from "@rag/runtime";
import { scopeFromRequest } from "./authz.js";

/**
 * MIME types accepted for browser uploads. Kept deliberately narrow — the
 * parser sidecar handles these document formats; arbitrary binaries are
 * rejected at the boundary. (Validated again, structurally, by the pipeline.)
 */
const ALLOWED_UPLOAD_MIME = new Set<string>([
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document", // .docx
  "application/msword", // .doc
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", // .xlsx
  "application/vnd.ms-excel", // .xls
  "application/vnd.openxmlformats-officedocument.presentationml.presentation", // .pptx
  "application/vnd.ms-powerpoint", // .ppt
  "text/plain",
  "text/markdown",
  "text/csv",
  "text/html",
]);

const CreateSourceBody = z.object({
  kind: SourceKind,
  name: z.string().min(1).max(120),
  // Connector-specific config — kept opaque here; connectors validate at use time.
  config: z.record(z.string(), z.unknown()),
});

const SyncBody = z.object({
  mode: z.enum(["full", "incremental"]).default("incremental"),
});

const IdParams = z.object({ id: z.string().guid() });

const PermissionEnforcementBody = z.object({ enabled: z.boolean() }).strict();

export async function registerSourceRoutes(
  app: FastifyInstance,
  deps: CoreDeps,
): Promise<void> {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  // Authorization for every route below is decided in `@rag/services`: each
  // handler passes the caller's scope and the service refuses (403 for a
  // non-admin create, otherwise a 404 identical to a missing id).

  // POST /sources — create (admin-only)
  typed.post(
    "/sources",
    { schema: { body: CreateSourceBody } },
    async (request, reply) => {
      const source = await createSource(
        deps,
        await scopeFromRequest(request),
        request.body,
      );
      return reply.code(201).send(source);
    },
  );

  // GET /sources — list (config-stripped and scoped by the service)
  typed.get("/sources", async (request) => {
    const sources = await listPublicSources(
      deps,
      await scopeFromRequest(request),
    );
    return { sources };
  });

  // GET /sources/:id — one
  typed.get("/sources/:id", { schema: { params: IdParams } }, async (request) =>
    getSource(deps, await scopeFromRequest(request), request.params.id),
  );

  // DELETE /sources/:id — purge a source and all its documents/chunks
  // Tighter per-route rate limit (6/min): a purge is irreversible and
  // administratively significant; burst protection mirrors the sync cap.
  typed.delete(
    "/sources/:id",
    {
      schema: { params: IdParams },
      config: { rateLimit: { max: 6, timeWindow: "1 minute" } },
    },
    async (request, reply) => {
      const { id } = request.params;
      await purgeSource(deps, await scopeFromRequest(request), id);

      request.log.info({ sourceId: id }, "source purged");

      return reply.code(204).send();
    },
  );

  // POST /sources/:id/sync — enqueue ingestion
  // Tighter per-route rate limit (6/min) — triggers a full connector sync job
  // that may hit external rate-limited APIs (Graph, Drive, Gmail) and queue
  // many embedding/parse tasks. The global 60/min bucket is too permissive here.
  typed.post(
    "/sources/:id/sync",
    {
      schema: {
        params: IdParams,
        body: SyncBody,
      },
      config: { rateLimit: { max: 6, timeWindow: "1 minute" } },
    },
    async (request, reply) => {
      const { id } = request.params;
      const { mode } = request.body;

      // NotFoundError (unknown or out-of-scope source) and
      // SyncAlreadyRunningError (duplicate) propagate to the central error
      // handler → 404 / 409.
      const result = await triggerSync(deps, await scopeFromRequest(request), {
        sourceId: id,
        mode,
      });

      request.log.info(
        {
          sourceId: id,
          mode,
          jobId: result.jobId,
          ingestionId: result.ingestionId,
        },
        "sync enqueued",
      );

      return reply.code(202).send(result);
    },
  );

  // POST /sources/:id/permission-enforcement — turn per-document permission
  // trimming (D-39) on or off. Admin-only (403 otherwise, decided in the
  // service). Enabling hides the source's documents and enqueues a full
  // resync (202); disabling enqueues nothing (200). Same tight limit as sync.
  typed.post(
    "/sources/:id/permission-enforcement",
    {
      schema: { params: IdParams, body: PermissionEnforcementBody },
      config: { rateLimit: { max: 6, timeWindow: "1 minute" } },
    },
    async (request, reply) => {
      const result = await setPermissionEnforcement(
        deps,
        await scopeFromRequest(request),
        {
          sourceId: request.params.id,
          enabled: request.body.enabled,
          actor: request.principal?.actor ?? "unknown",
        },
      );
      return reply.code(result.sync ? 202 : 200).send(result);
    },
  );

  // POST /sources/:id/documents — upload a single file into a `custom` source.
  // The service checks the target, then calls `readFile` below, then stores
  // the original, records a `pending_uploads` row and enqueues an incremental
  // sync; the custom connector ingests the staged file on the worker.
  // Multipart, so the body is read via `request.file()` (no Zod body schema).
  typed.post(
    "/sources/:id/documents",
    { schema: { params: IdParams } },
    async (request, reply) => {
      const { id } = request.params;
      let sizeBytes = 0;

      const readFile = async (): Promise<StagedFile> => {
        const file = await request.file();
        if (!file) {
          throw new ValidationError("multipart upload contained no file");
        }

        if (!ALLOWED_UPLOAD_MIME.has(file.mimetype)) {
          throw new ValidationError(`unsupported file type: ${file.mimetype}`);
        }

        // Buffer the file. @fastify/multipart throws a 413 past the configured
        // fileSize limit; `truncated` is a belt-and-suspenders guard in case
        // the throwing behavior is ever disabled.
        const content = await file.toBuffer();
        if (file.file.truncated) {
          throw new ValidationError("file exceeds the upload size limit");
        }
        if (content.byteLength === 0) {
          throw new ValidationError("uploaded file is empty");
        }

        sizeBytes = content.byteLength;
        return { filename: file.filename, mimeType: file.mimetype, content };
      };

      const result = await stageUpload(
        deps,
        await scopeFromRequest(request),
        id,
        readFile,
      );

      request.log.info(
        {
          sourceId: id,
          externalId: result.documentId,
          filename: result.filename,
          sizeBytes,
          ingestionId: result.ingestionId,
        },
        "document upload staged and sync enqueued",
      );

      return reply.code(202).send(result);
    },
  );
}
