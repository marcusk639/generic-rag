import {
  addAccessGroupMember,
  createAccessGroup,
  getAccessGroup,
  grantAccessGroupSource,
  listAccessGroupMembers,
  listAccessGroupSources,
  listAccessGroups,
  removeAccessGroupMember,
  revokeAccessGroupSource,
  type NotFound,
} from "@rag/services";
import type { CoreDeps } from "@rag/runtime";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { scopeFromRequest } from "./authz.js";

/**
 * Admin API for access groups — who may read which sources via a group.
 * Thin: gate, validate, call `@rag/services`, map the outcome to a status.
 *
 *   GET    /admin/access-groups
 *   POST   /admin/access-groups                          { name, description? }
 *   GET    /admin/access-groups/:groupId
 *   GET    /admin/access-groups/:groupId/members         ?includeRevoked=true
 *   POST   /admin/access-groups/:groupId/members         { userId }
 *   DELETE /admin/access-groups/:groupId/members/:userId (soft revoke)
 *   GET    /admin/access-groups/:groupId/sources         ?includeRevoked=true
 *   POST   /admin/access-groups/:groupId/sources         { sourceId }
 *   DELETE /admin/access-groups/:groupId/sources/:sourceId (soft revoke)
 *
 * Only an admin principal with an actor may call these (403 otherwise). The
 * gate runs as `preValidation`, BEFORE input validation, so a non-admin learns
 * nothing about the input rules; the service re-checks the scope, since it is
 * the authority. DELETE never removes a row: it sets revoked_at/revoked_by.
 */

const BASE = "/admin/access-groups";

/** Text ids: legacy groups kept their free-form client ids (migration 0025). */
const GroupId = z.string().min(1).max(256);
const UserId = z.string().trim().min(1).max(256);
const GroupParams = z.object({ groupId: GroupId });
const MemberParams = z.object({ groupId: GroupId, userId: UserId });
const SourceParams = z.object({
  groupId: GroupId,
  sourceId: z.string().uuid(),
});
const ListQuery = z.object({
  includeRevoked: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
});
const CreateBody = z.strictObject({
  name: z.string().trim().min(1).max(200),
  description: z.string().trim().max(2000).optional(),
});
const MemberBody = z.strictObject({ userId: UserId });
const SourceBody = z.strictObject({ sourceId: z.string().uuid() });

function error(code: string, message: string) {
  return { error: { code, message } };
}

async function requireGroupAdmin(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const principal = request.principal;
  if (principal?.kind !== "admin" || !principal.actor) {
    request.log.warn(
      { principalKind: principal?.kind ?? "unknown" },
      "access group route forbidden: admin principal required",
    );
    await reply
      .code(403)
      .send(
        error(
          "FORBIDDEN",
          "managing access groups requires an admin principal",
        ),
      );
  }
}

/** The acting principal's actor label; the gate guarantees it exists. */
const actorOf = (request: FastifyRequest): string =>
  request.principal?.actor ?? "unknown";

const MISSING: Record<NotFound["what"], string> = {
  group: "no such access group",
  source: "no such source",
  membership: "no active membership for this user in this group",
  grant: "no active grant of this source to this group",
};

function notFound(reply: FastifyReply, outcome: NotFound) {
  return reply.code(404).send(error("NOT_FOUND", MISSING[outcome.what]));
}

export async function registerAccessGroupRoutes(
  app: FastifyInstance,
  deps: CoreDeps,
): Promise<void> {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const read = { preValidation: requireGroupAdmin };
  const write = {
    preValidation: requireGroupAdmin,
    config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
  };

  typed.get(BASE, read, async (request) => ({
    groups: await listAccessGroups(deps, await scopeFromRequest(request)),
  }));

  typed.post(
    BASE,
    { ...write, schema: { body: CreateBody } },
    async (request, reply) => {
      const result = await createAccessGroup(
        deps,
        await scopeFromRequest(request),
        {
          name: request.body.name,
          description: request.body.description ?? null,
          actor: actorOf(request),
        },
      );
      return result.status === "ok"
        ? reply.code(201).send(result.group)
        : reply
            .code(409)
            .send(error("CONFLICT", "an access group with that name exists"));
    },
  );

  typed.get(
    `${BASE}/:groupId`,
    { ...read, schema: { params: GroupParams } },
    async (request, reply) => {
      const out = await getAccessGroup(
        deps,
        await scopeFromRequest(request),
        request.params.groupId,
      );
      return out.status === "ok" ? out.value : notFound(reply, out);
    },
  );

  typed.get(
    `${BASE}/:groupId/members`,
    { ...read, schema: { params: GroupParams, querystring: ListQuery } },
    async (request, reply) => {
      const out = await listAccessGroupMembers(
        deps,
        await scopeFromRequest(request),
        request.params.groupId,
        { includeRevoked: request.query.includeRevoked },
      );
      return out.status === "ok"
        ? { members: out.value }
        : notFound(reply, out);
    },
  );

  typed.post(
    `${BASE}/:groupId/members`,
    { ...write, schema: { params: GroupParams, body: MemberBody } },
    async (request, reply) => {
      const out = await addAccessGroupMember(
        deps,
        await scopeFromRequest(request),
        {
          groupId: request.params.groupId,
          userId: request.body.userId,
          actor: actorOf(request),
        },
      );
      return out.status === "ok" ? out.value : notFound(reply, out);
    },
  );

  typed.delete(
    `${BASE}/:groupId/members/:userId`,
    { ...write, schema: { params: MemberParams } },
    async (request, reply) => {
      const out = await removeAccessGroupMember(
        deps,
        await scopeFromRequest(request),
        { ...request.params, actor: actorOf(request) },
      );
      return out.status === "ok"
        ? reply.code(204).send()
        : notFound(reply, out);
    },
  );

  typed.get(
    `${BASE}/:groupId/sources`,
    { ...read, schema: { params: GroupParams, querystring: ListQuery } },
    async (request, reply) => {
      const out = await listAccessGroupSources(
        deps,
        await scopeFromRequest(request),
        request.params.groupId,
        { includeRevoked: request.query.includeRevoked },
      );
      return out.status === "ok"
        ? { sources: out.value }
        : notFound(reply, out);
    },
  );

  typed.post(
    `${BASE}/:groupId/sources`,
    { ...write, schema: { params: GroupParams, body: SourceBody } },
    async (request, reply) => {
      const out = await grantAccessGroupSource(
        deps,
        await scopeFromRequest(request),
        {
          groupId: request.params.groupId,
          sourceId: request.body.sourceId,
          actor: actorOf(request),
        },
      );
      if (out.status !== "ok") return notFound(reply, out);
      return reply.code(out.value.created ? 201 : 200).send(out.value.grant);
    },
  );

  typed.delete(
    `${BASE}/:groupId/sources/:sourceId`,
    { ...write, schema: { params: SourceParams } },
    async (request, reply) => {
      const out = await revokeAccessGroupSource(
        deps,
        await scopeFromRequest(request),
        { ...request.params, actor: actorOf(request) },
      );
      return out.status === "ok"
        ? reply.code(204).send()
        : notFound(reply, out);
    },
  );
}
