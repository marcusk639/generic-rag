import { canManagePromptsFor, consumerIdSchema, type Config } from "@rag/core";
import {
  deleteConsumerPrompt,
  getConsumerPrompt,
  previewConsumerPrompt,
  putConsumerPrompt,
  type ConsumerPromptView,
} from "@rag/services";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import type { CoreDeps } from "@rag/runtime";
import {
  actorOf,
  error,
  etag,
  parseIfMatch,
  preconditionFailed,
  rejected,
} from "./prompt-route-helpers.js";

/**
 * Admin API for per-consumer generation prompts. Thin: authorize, validate,
 * call `@rag/services`, map the result to a status. Business logic (screening,
 * composition, storage) lives in the service.
 *
 *   GET    /admin/consumers/:consumerId/prompts/generation-system
 *   PUT    /admin/consumers/:consumerId/prompts/generation-system
 *   POST   /admin/consumers/:consumerId/prompts/generation-system/preview
 *   DELETE /admin/consumers/:consumerId/prompts/generation-system
 *
 * Every route requires the prompt-management capability for the consumer in
 * the path (403 otherwise): a global prompt admin reaches any consumer, a
 * client admin only its own. Checked BEFORE input validation so an
 * unauthorized caller learns nothing about the input rules, and before any
 * read so a 403 never reveals whether another consumer has a prompt. The
 * active row id is the ETag; `If-Match` makes
 * PUT and DELETE a compare-and-swap (412 on mismatch). Logs carry the
 * consumer id and screening rule ids only — never prompt content.
 */

const BASE = "/admin/consumers/:consumerId/prompts/generation-system";

/** Upload cap; the 8,000-code-point content limit is enforced by screening. */
const BODY_LIMIT = 64 * 1024;

const Params = z.object({ consumerId: consumerIdSchema });

const Upload = z.strictObject({
  mode: z.enum(["combine", "replace"]),
  content: z.string(),
});

/**
 * `preValidation`: the capability gate. Runs after auth, before validation,
 * so the path parameter is still the raw routed string — an exact match
 * against the principal's own consumerId is all a client admin can pass.
 */
async function requirePromptAdmin(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const { consumerId } = request.params as { consumerId?: unknown };
  const allowed =
    typeof consumerId === "string" &&
    canManagePromptsFor(request.principal, consumerId);
  if (!allowed || !request.principal?.actor) {
    request.log.warn(
      { principalKind: request.principal?.kind ?? "unknown" },
      "consumer prompt route forbidden: missing prompt-management capability",
    );
    await reply
      .code(403)
      .send(
        error(
          "FORBIDDEN",
          "managing consumer prompts requires the prompt-management capability",
        ),
      );
  }
}

function ok(reply: FastifyReply, view: ConsumerPromptView) {
  if (view.id) void reply.header("etag", etag(view.id));
  return reply.code(200).send(view);
}

export async function registerConsumerPromptRoutes(
  app: FastifyInstance,
  deps: CoreDeps,
  config: Config,
): Promise<void> {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const patternSets = config.sensitivePatternSets;
  const write = { rateLimit: { max: 20, timeWindow: "1 minute" } };

  typed.get(
    BASE,
    { schema: { params: Params }, preValidation: requirePromptAdmin },
    async (request, reply) => {
      const view = await getConsumerPrompt(deps, request.params.consumerId);
      if (!view) {
        return reply
          .code(404)
          .send(error("NOT_FOUND", "no active consumer prompt"));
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
      const result = await putConsumerPrompt(
        deps,
        {
          consumerId: request.params.consumerId,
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
          return rejected(reply, result.report);
        case "precondition_failed":
          return preconditionFailed(reply, result.currentId);
        case "conflict":
          return reply
            .code(409)
            .send(
              error(
                "CONFLICT",
                "a concurrent write changed this consumer prompt; retry",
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
      const result = await previewConsumerPrompt(
        deps,
        request.params.consumerId,
        request.body,
        patternSets,
      );
      return result.status === "ok"
        ? ok(reply, result.prompt)
        : rejected(reply, result.report);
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
      const result = await deleteConsumerPrompt(deps, {
        consumerId: request.params.consumerId,
        actor: actorOf(request),
        ifMatch: parseIfMatch(request.headers["if-match"]),
      });
      switch (result.status) {
        case "ok":
          return reply.code(204).send();
        case "not_found":
          return reply
            .code(404)
            .send(error("NOT_FOUND", "no active consumer prompt"));
        case "precondition_failed":
          return preconditionFailed(reply, result.currentId);
      }
    },
  );
}
