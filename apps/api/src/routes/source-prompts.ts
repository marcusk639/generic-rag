import { canManagePrompts, NotFoundError, type Config } from "@rag/core";
import {
  deleteSourcePrompt,
  getSource,
  getSourcePrompt,
  previewSourcePrompt,
  putSourcePrompt,
  type SourcePromptView,
} from "@rag/services";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import type { CoreDeps } from "@rag/runtime";
import { scopeFromRequest } from "./authz.js";
import {
  actorOf,
  error,
  etag,
  parseIfMatch,
  preconditionFailed,
  rejected,
} from "./prompt-route-helpers.js";

/**
 * Admin API for per-source ("knowledge base") generation prompts. Thin:
 * authorize, validate, call `@rag/services`, map the result to a status.
 *
 *   GET    /admin/sources/:sourceId/prompts/generation-system
 *   PUT    /admin/sources/:sourceId/prompts/generation-system
 *   POST   /admin/sources/:sourceId/prompts/generation-system/preview
 *   DELETE /admin/sources/:sourceId/prompts/generation-system
 *
 * A source is shared across consumers, so only a global prompt admin
 * (`canManagePrompts`) may manage its prompt; a client admin that can manage
 * its own consumer's prompt is refused. The gate runs BEFORE validation and
 * before any read, so an unauthorized caller learns nothing about the input
 * rules or whether a source or prompt exists. The active row id is the ETag;
 * `If-Match` makes PUT and DELETE a compare-and-swap (412 on mismatch). Logs
 * carry the source id and screening rule ids only, never prompt content.
 */

const BASE = "/admin/sources/:sourceId/prompts/generation-system";

/** Upload cap; the 8,000-code-point content limit is enforced by screening. */
const BODY_LIMIT = 64 * 1024;

const NOUN = "source prompt";

const Params = z.object({ sourceId: z.string().guid() });

/** Additive only: there is no `mode`, so a body carrying one is a 400. */
const Upload = z.strictObject({ content: z.string() });

/** `preValidation`: the global prompt-admin gate (403 otherwise). */
async function requirePromptAdmin(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  if (!canManagePrompts(request.principal) || !request.principal?.actor) {
    request.log.warn(
      { principalKind: request.principal?.kind ?? "unknown" },
      "source prompt route forbidden: missing prompt-management capability",
    );
    await reply
      .code(403)
      .send(
        error(
          "FORBIDDEN",
          "managing source prompts requires the prompt-management capability",
        ),
      );
  }
}

const sourceNotFound = (reply: FastifyReply) =>
  reply.code(404).send(error("SOURCE_NOT_FOUND", "source not found"));

function ok(reply: FastifyReply, view: SourcePromptView) {
  if (view.id) void reply.header("etag", etag(view.id));
  return reply.code(200).send(view);
}

export async function registerSourcePromptRoutes(
  app: FastifyInstance,
  deps: CoreDeps,
  config: Config,
): Promise<void> {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const patternSets = config.sensitivePatternSets;
  const read = { rateLimit: { max: 60, timeWindow: "1 minute" } };
  const write = { rateLimit: { max: 20, timeWindow: "1 minute" } };

  typed.get(
    BASE,
    {
      schema: { params: Params },
      preValidation: requirePromptAdmin,
      config: read,
    },
    async (request, reply) => {
      const { sourceId } = request.params;
      // getSourcePrompt returns null for both "no prompt" and "no such
      // source"; the existence check tells them apart.
      try {
        await getSource(deps, await scopeFromRequest(request), sourceId);
      } catch (err) {
        if (err instanceof NotFoundError) return sourceNotFound(reply);
        throw err;
      }
      const view = await getSourcePrompt(deps, sourceId);
      if (!view) {
        return reply
          .code(404)
          .send(error("NOT_FOUND", "no active source prompt"));
      }
      return ok(reply, view);
    },
  );

  typed.put(
    BASE,
    {
      schema: { params: Params, body: Upload },
      bodyLimit: BODY_LIMIT,
      preValidation: requirePromptAdmin,
      config: write,
    },
    async (request, reply) => {
      const result = await putSourcePrompt(
        deps,
        {
          sourceId: request.params.sourceId,
          upload: request.body,
          actor: actorOf(request),
          ifMatch: parseIfMatch(request.headers["if-match"]),
        },
        patternSets,
      );
      switch (result.status) {
        case "ok":
          return ok(reply, result.prompt);
        case "rejected":
          return rejected(reply, result.report, NOUN);
        case "precondition_failed":
          return preconditionFailed(reply, result.currentId, NOUN);
        case "source_not_found":
          return sourceNotFound(reply);
        case "conflict":
          return reply
            .code(409)
            .send(
              error(
                "CONFLICT",
                "a concurrent write changed this source prompt; retry",
              ),
            );
      }
    },
  );

  typed.post(
    `${BASE}/preview`,
    {
      schema: { params: Params, body: Upload },
      bodyLimit: BODY_LIMIT,
      preValidation: requirePromptAdmin,
      config: write,
    },
    async (request, reply) => {
      const result = await previewSourcePrompt(
        deps,
        request.params.sourceId,
        request.body,
        patternSets,
      );
      switch (result.status) {
        case "ok":
          return ok(reply, result.prompt);
        case "rejected":
          return rejected(reply, result.report, NOUN);
        case "source_not_found":
          return sourceNotFound(reply);
      }
    },
  );

  typed.delete(
    BASE,
    {
      schema: { params: Params },
      preValidation: requirePromptAdmin,
      config: write,
    },
    async (request, reply) => {
      const result = await deleteSourcePrompt(deps, {
        sourceId: request.params.sourceId,
        actor: actorOf(request),
        ifMatch: parseIfMatch(request.headers["if-match"]),
      });
      switch (result.status) {
        case "ok":
          return reply.code(200).send({ id: result.id });
        case "not_found":
          return reply
            .code(404)
            .send(error("NOT_FOUND", "no active source prompt"));
        case "precondition_failed":
          return preconditionFailed(reply, result.currentId, NOUN);
      }
    },
  );
}
