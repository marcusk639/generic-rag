import type { Config } from "@rag/core";
import {
  conversationHistorySchema,
  filterSchema,
  MAX_ASK_TOP_K,
  RagError,
  sourceIdsSchema,
} from "@rag/core";
import {
  askQuestion,
  askQuestionStream,
  type AskStreamEvent,
  GenerationNotConfiguredError,
} from "@rag/services";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import type { CoreDeps } from "@rag/runtime";
import {
  callerFromRequest,
  consumerIdFromRequest,
  scopeFromRequest,
} from "./authz.js";

const AskBody = z.object({
  question: z.string().min(1).max(2000),
  topK: z.number().int().positive().max(MAX_ASK_TOP_K).optional(),
  sourceIds: sourceIdsSchema.optional(),
  // Shared bounded metadata filter (@rag/core/validation).
  filter: filterSchema.optional(),
  // Prior turns; used only to rewrite a follow-up for retrieval.
  history: conversationHistorySchema.optional(),
});

/**
 * What the SSE `error` event may say.
 *
 * This path writes its 200 header before generation begins, so it cannot use
 * the status mapping in `error-handler.ts` — every failure used to flatten to
 * "Generation failed.". That defeated the air-gap verification in
 * `docs/operations/LOCAL-GENERATION.md`: the documented signal is `EGRESS_BLOCKED`, and
 * through `apps/web` (the only consumer of this stream) an operator saw the
 * same string an unreachable model produces.
 *
 * Only these two codes are echoed. Both are server-side policy decisions about
 * configuration rather than about the user's data, and their messages carry a
 * hostname or sensitive-data pattern labels — not document text. Anything else keeps the
 * generic message, because an arbitrary error here can carry connection
 * details. Adding a code to this set means auditing that error's message.
 */
const STREAMABLE_ERROR_CODES = new Set([
  "EGRESS_BLOCKED",
  "COMPLIANCE_VIOLATION",
]);

function streamErrorPayload(err: unknown): {
  message: string;
  code?: string;
} {
  if (err instanceof RagError && STREAMABLE_ERROR_CODES.has(err.code)) {
    return { code: err.code, message: err.message };
  }
  return { message: "Generation failed." };
}

/**
 * Forward service stream events to an SSE sink, stopping as soon as the client
 * is gone. Breaking out of `for await` calls the generator's `return()`, which
 * unwinds `askQuestionStream` and the provider stream beneath it instead of
 * letting a model finish an answer nobody will read.
 */
export async function pumpAskStream(
  events: AsyncIterable<AskStreamEvent>,
  sink: {
    write: (chunk: string) => void;
    isClosed: () => boolean;
  },
): Promise<void> {
  for await (const event of events) {
    if (sink.isClosed()) break;
    if (event.type === "done") {
      // An explicit field list, never a spread: anything added to the event
      // later stays server-side.
      sink.write(
        `event: done\ndata: ${JSON.stringify({
          citations: event.citations,
          citationWarnings: event.citationWarnings,
          retrieved: event.retrieved,
          reviewStatus: event.reviewStatus,
          disclaimer: event.disclaimer,
          answerId: event.answerId,
        })}\n\n`,
      );
    } else {
      sink.write(`event: token\ndata: ${JSON.stringify(event.text)}\n\n`);
    }
    if (sink.isClosed()) break;
  }
}

export async function registerAskRoute(
  app: FastifyInstance,
  deps: CoreDeps,
  config: Config,
): Promise<void> {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  // POST /ask — retrieval + generation. Thin adapter: validate → service.
  // The generator-null guard and empty-results short-circuit live in
  // `askQuestion`; GenerationNotConfiguredError maps to 503 via the central
  // error handler (STATUS_BY_CODE). The service enforces the confidentiality
  // scope and PII allowlist and writes the audit row; the route only resolves
  // the principal's scope and who the row is for.
  //
  // Tighter per-route rate limit (10/min) — each request triggers an embedding
  // call + full LLM generation, so cost exposure is much higher than a plain
  // read. The global 60/min default applies to all other routes.
  typed.post(
    "/ask",
    {
      schema: { body: AskBody },
      config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
    },
    async (request) =>
      askQuestion(
        deps,
        request.body,
        config.retrieval.defaultTopK,
        await scopeFromRequest(request),
        consumerIdFromRequest(request),
        callerFromRequest(request),
        config.retrieval.maxChunksPerDocument,
        {
          neighborExpansion: config.retrieval.neighborExpansion,
          minDenseSimilarity: config.retrieval.minDenseSimilarity,
        },
      ),
  );

  // POST /ask/stream — same retrieval + generation as /ask, but streamed as SSE
  // so the chat client can render tokens as they arrive. The generator-null
  // case is rejected BEFORE hijacking the reply, so it still maps to a 503 JSON
  // envelope via the central error handler; once streaming starts, failures are
  // surfaced as an `error` SSE event (status is already committed to 200).
  //
  // SSE event contract (consumed by apps/web/src/lib/stream-chat.ts):
  //   event: token  data: <JSON-encoded string chunk>
  //   event: done   data: {citations, citationWarnings, retrieved, reviewStatus, disclaimer, answerId}
  //   event: error  data: {message}
  typed.post(
    "/ask/stream",
    {
      schema: { body: AskBody },
      config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
    },
    async (request, reply) => {
      if (!deps.generator) {
        throw new GenerationNotConfiguredError();
      }
      const scope = await scopeFromRequest(request);

      reply.hijack();
      const raw = reply.raw;
      raw.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      });

      // A client that disconnects (closed tab, new question) must not keep a
      // model generating: stop pulling, which finalizes the service generator
      // and, through it, the provider's stream.
      let clientGone = false;
      raw.on("close", () => {
        if (!raw.writableFinished) clientGone = true;
      });

      try {
        await pumpAskStream(
          askQuestionStream(
            deps,
            request.body,
            config.retrieval.defaultTopK,
            scope,
            consumerIdFromRequest(request),
            callerFromRequest(request),
            config.retrieval.maxChunksPerDocument,
            {
              neighborExpansion: config.retrieval.neighborExpansion,
              minDenseSimilarity: config.retrieval.minDenseSimilarity,
            },
          ),
          {
            isClosed: () => clientGone,
            write: (chunk) => raw.write(chunk),
          },
        );
      } catch (err) {
        // The scope/PII boundary is enforced inside the service; never echo the
        // raw error (it may carry connection details). Log server-side instead.
        deps.logger.error({ err }, "ask/stream generation failed");
        raw.write(
          `event: error\ndata: ${JSON.stringify(streamErrorPayload(err))}\n\n`,
        );
      } finally {
        raw.end();
      }
    },
  );
}
