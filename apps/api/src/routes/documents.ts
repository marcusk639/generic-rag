import { getDocumentById, getDocumentDownload } from "@rag/services";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { attachmentContentDisposition } from "@rag/core";
import { callerFromRequest, scopeFromRequest } from "./authz.js";
import type { CoreDeps } from "@rag/runtime";

const IdParams = z.object({ id: z.string().guid() });

export async function registerDocumentRoutes(
  app: FastifyInstance,
  deps: CoreDeps,
): Promise<void> {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  // GET /documents/:id — return the full document row (parsed markdown +
  // metadata). Thin adapter: getDocumentById throws NotFoundError → 404.
  typed.get(
    "/documents/:id",
    { schema: { params: IdParams } },
    async (request) => {
      // The service enforces P1b (forbidden source is indistinguishable from a
      // missing id — same NotFoundError → 404) and the PII metadata allowlist;
      // the route only resolves the principal's scope and delegates.
      return getDocumentById(
        deps,
        request.params.id,
        await scopeFromRequest(request),
      );
    },
  );

  // GET /documents/:id/download — stream the ORIGINAL file bytes as an
  // attachment. Same scope check as getDocumentById (forbidden/missing/
  // not-stored all surface as 404 via NotFoundError). Streams from the object
  // store; bytes never pass through the markdown/metadata path. The service
  // writes the `download` audit row, attributed to the request's channel.
  typed.get(
    "/documents/:id/download",
    { schema: { params: IdParams } },
    async (request, reply) => {
      const dl = await getDocumentDownload(
        deps,
        request.params.id,
        await scopeFromRequest(request),
        callerFromRequest(request),
      );
      reply.header("content-type", dl.contentType);
      // RFC 6266: an ASCII `filename` plus `filename*` for any other title.
      // A raw non-ASCII title is an invalid header value (500 after the
      // object was opened and an ok row written).
      reply.header(
        "content-disposition",
        attachmentContentDisposition(dl.filename),
      );
      if (dl.contentLength != null) {
        reply.header("content-length", String(dl.contentLength));
      }
      return reply.send(dl.body);
    },
  );
}
