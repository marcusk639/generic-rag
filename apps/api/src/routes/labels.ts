import {
  canManageLabels,
  LABEL_SOURCES,
  MAX_LABEL_NAME_LENGTH,
} from "@rag/core";
import {
  appendLabelPolicy,
  createSensitivityLabel,
  getLabelPolicy,
  listLabelPolicyVersions,
  listSensitivityLabels,
  retireSensitivityLabel,
  setSourceSensitivityLabel,
  updateSensitivityLabel,
} from "@rag/services";
import type { CoreDeps } from "@rag/runtime";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";

/**
 * Admin API for sensitivity labels: the catalogue, the append-only policy,
 * and a source's label. Thin: gate, validate, call `@rag/services`, map the
 * outcome to a status. The service re-checks authorization; it is the
 * authority.
 *
 *   GET    /admin/labels                      ?includeRetired=true
 *   POST   /admin/labels                      { name, rank, externalId?, exposeSourceUrl?, description? }
 *   PATCH  /admin/labels/:labelId             { name?, rank?, externalId?, exposeSourceUrl?, description? }
 *   DELETE /admin/labels/:labelId             (soft: retires the label, never deletes it)
 *   GET    /admin/label-policy                current version + the servable subset
 *   GET    /admin/label-policy/versions       ?limit=
 *   POST   /admin/label-policy                { allowedLabelIds, identifierEscalationLabelId, termEscalationLabelId, reason, expectedVersion? }
 *   PUT    /admin/sources/:sourceId/label     { labelId, labelSource }
 *
 * Reads need an admin principal; writes need the label-admin capability
 * (`canManageLabels`). Both gates run as `preValidation`, BEFORE input
 * validation, so a refused caller learns nothing about the input rules.
 */

const LabelId = z.string().uuid();
const Name = z.string().trim().min(1).max(MAX_LABEL_NAME_LENGTH);
const ExternalId = z.string().trim().min(1).max(256).nullable();
const Description = z.string().trim().max(2000).nullable();
const Rank = z.number().int().min(-1_000_000).max(1_000_000);

const LabelParams = z.object({ labelId: LabelId });
const SourceParams = z.object({ sourceId: z.string().uuid() });
const ListQuery = z.object({
  includeRetired: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
});
const VersionsQuery = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
const CreateBody = z.strictObject({
  name: Name,
  rank: Rank,
  externalId: ExternalId.optional(),
  exposeSourceUrl: z.boolean().optional(),
  description: Description.optional(),
});
const PatchBody = z
  .strictObject({
    name: Name.optional(),
    rank: Rank.optional(),
    externalId: ExternalId.optional(),
    exposeSourceUrl: z.boolean().optional(),
    description: Description.optional(),
  })
  .refine((b) => Object.keys(b).length > 0, {
    message: "at least one field is required",
  });
const PolicyBody = z.strictObject({
  allowedLabelIds: z.array(LabelId).max(1000),
  identifierEscalationLabelId: LabelId.nullable(),
  termEscalationLabelId: LabelId.nullable(),
  reason: z.string().trim().min(1).max(2000),
  expectedVersion: z.number().int().min(0).optional(),
});
const SourceLabelBody = z.strictObject({
  labelId: LabelId.nullable(),
  labelSource: z.enum(LABEL_SOURCES),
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
    `label route forbidden: ${why}`,
  );
  await reply.code(403).send(error("FORBIDDEN", why));
}

async function requireLabelReader(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  if (request.principal?.kind !== "admin") {
    await forbid(
      request,
      reply,
      "reading sensitivity labels requires an admin principal",
    );
  }
}

async function requireLabelWriter(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  if (!canManageLabels(request.principal) || !request.principal?.actor) {
    await forbid(
      request,
      reply,
      "managing sensitivity labels requires the label-admin capability",
    );
  }
}

const CONFLICT: Record<"name" | "externalId", string> = {
  name: "a label with that name exists (names are unique, case-insensitively)",
  externalId: "a label with that external id exists",
};

export async function registerLabelRoutes(
  app: FastifyInstance,
  deps: CoreDeps,
): Promise<void> {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const read = { preValidation: requireLabelReader };
  const write = {
    preValidation: requireLabelWriter,
    config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
  };
  const who = (request: FastifyRequest) => request.principal ?? null;

  typed.get(
    "/admin/labels",
    { ...read, schema: { querystring: ListQuery } },
    async (request) => ({
      labels: await listSensitivityLabels(deps, who(request), {
        includeRetired: request.query.includeRetired,
      }),
    }),
  );

  typed.post(
    "/admin/labels",
    { ...write, schema: { body: CreateBody } },
    async (request, reply) => {
      const out = await createSensitivityLabel(
        deps,
        who(request),
        request.body,
      );
      return out.status === "ok"
        ? reply.code(201).send(out.label)
        : reply.code(409).send(error("CONFLICT", CONFLICT[out.field]));
    },
  );

  typed.patch(
    "/admin/labels/:labelId",
    { ...write, schema: { params: LabelParams, body: PatchBody } },
    async (request, reply) => {
      const out = await updateSensitivityLabel(
        deps,
        who(request),
        request.params.labelId,
        request.body,
      );
      switch (out.status) {
        case "ok":
          return { ...out.label, sweepEnqueued: out.sweepEnqueued };
        case "not_found":
          return reply.code(404).send(error("NOT_FOUND", "no such label"));
        case "retired":
          return reply
            .code(409)
            .send(error("CONFLICT", "a retired label cannot be changed"));
        case "never_allow_locked":
          return reply
            .code(409)
            .send(
              error(
                "CONFLICT",
                "a label named in LABELS_NEVER_ALLOW cannot be renamed or given a different external id",
              ),
            );
        case "conflict":
          return reply.code(409).send(error("CONFLICT", CONFLICT[out.field]));
      }
    },
  );

  typed.delete(
    "/admin/labels/:labelId",
    { ...write, schema: { params: LabelParams } },
    async (request, reply) => {
      const out = await retireSensitivityLabel(
        deps,
        who(request),
        request.params.labelId,
      );
      if (out.status === "ok") {
        return { ...out.label, sweepEnqueued: out.sweepEnqueued };
      }
      return out.status === "not_found"
        ? reply.code(404).send(error("NOT_FOUND", "no such label"))
        : reply
            .code(409)
            .send(error("CONFLICT", "the label is already retired"));
    },
  );

  typed.get("/admin/label-policy", read, async (request) =>
    getLabelPolicy(deps, who(request)),
  );

  typed.get(
    "/admin/label-policy/versions",
    { ...read, schema: { querystring: VersionsQuery } },
    async (request) => ({
      versions: await listLabelPolicyVersions(deps, who(request), {
        limit: request.query.limit,
      }),
    }),
  );

  typed.post(
    "/admin/label-policy",
    { ...write, schema: { body: PolicyBody } },
    async (request, reply) => {
      const out = await appendLabelPolicy(deps, who(request), request.body);
      switch (out.status) {
        case "ok":
          return reply.code(201).send({
            policy: out.policy,
            tightened: out.tightened,
            sweepEnqueued: out.sweepEnqueued,
          });
        case "invalid":
          return reply.code(400).send({
            error: {
              code: "VALIDATION_ERROR",
              message:
                "the policy names labels that are unknown, retired, or in LABELS_NEVER_ALLOW",
              violations: out.violations,
            },
          });
        case "stale":
          return reply.code(409).send({
            error: {
              code: "CONFLICT",
              message: "the policy changed since expectedVersion",
              currentVersion: out.currentVersion,
            },
          });
      }
    },
  );

  typed.put(
    "/admin/sources/:sourceId/label",
    { ...write, schema: { params: SourceParams, body: SourceLabelBody } },
    async (request, reply) => {
      const out = await setSourceSensitivityLabel(
        deps,
        who(request),
        request.params.sourceId,
        request.body,
      );
      switch (out.status) {
        case "ok":
          return {
            sourceId: request.params.sourceId,
            labelId: request.body.labelId,
            labelSource: request.body.labelSource,
          };
        case "not_found":
          return reply
            .code(404)
            .send(error("NOT_FOUND", `no such ${out.what}`));
        case "retired":
          return reply
            .code(409)
            .send(error("CONFLICT", "a retired label cannot be assigned"));
      }
    },
  );
}
