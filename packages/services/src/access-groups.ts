import type { AuthorizationScope } from "@rag/core";
import {
  createAccessGroup as dbCreateAccessGroup,
  getAccessGroup as dbGetAccessGroup,
  getSource,
  grantGroupMembership,
  grantGroupSource,
  listAccessGroups as dbListAccessGroups,
  listGroupMembers,
  listGroupSources,
  revokeGroupMembership,
  revokeGroupSource,
  type AccessGroup,
  type AccessGroupMember,
  type AccessGroupSourceGrant,
  type AccessGroupSummary,
  type GroupSourceGrantView,
} from "@rag/db";
import type { ServiceDeps } from "./deps.js";
import { AccessGroupForbiddenError } from "./errors.js";

/**
 * Access-group administration, shared by every transport. Authorization is
 * decided HERE: only an admin (unrestricted) scope may read or change groups,
 * and a refused caller is stopped before any database read, so a refusal
 * reveals nothing about which groups, members or sources exist.
 *
 * Every write takes the acting principal's `actor` and records it
 * (created_by / granted_by / revoked_by). Nothing is hard-deleted: removing a
 * member or a source grant sets revoked_at, and groups have no delete.
 *
 * Logs carry ids and the actor only.
 */

type Deps = Pick<ServiceDeps, "db" | "logger">;

export type NotFound = {
  status: "not_found";
  what: "group" | "source" | "membership" | "grant";
};
export type Outcome<T> = { status: "ok"; value: T } | NotFound;

function requireAdmin(scope: AuthorizationScope): void {
  if (scope.enforcedSourceIds !== null) throw new AccessGroupForbiddenError();
}

const notFound = (what: NotFound["what"]): NotFound => ({
  status: "not_found",
  what,
});

/** Runs `then` only when the group exists. */
async function withGroup<T>(
  deps: Deps,
  groupId: string,
  then: () => Promise<Outcome<T>>,
): Promise<Outcome<T>> {
  return (await dbGetAccessGroup(deps.db, groupId))
    ? then()
    : notFound("group");
}

export async function listAccessGroups(
  deps: Deps,
  scope: AuthorizationScope,
): Promise<AccessGroupSummary[]> {
  requireAdmin(scope);
  return dbListAccessGroups(deps.db);
}

export async function createAccessGroup(
  deps: Deps,
  scope: AuthorizationScope,
  input: { name: string; description?: string | null; actor: string },
): Promise<{ status: "ok"; group: AccessGroup } | { status: "conflict" }> {
  requireAdmin(scope);
  const result = await dbCreateAccessGroup(deps.db, {
    name: input.name,
    description: input.description ?? null,
    createdBy: input.actor,
  });
  if (result.status === "name_taken") return { status: "conflict" };
  deps.logger.info(
    {
      groupId: result.group.id,
      actor: input.actor,
      marker: "access_group.created",
    },
    "access group created",
  );
  return result;
}

export async function getAccessGroup(
  deps: Deps,
  scope: AuthorizationScope,
  groupId: string,
): Promise<Outcome<AccessGroup>> {
  requireAdmin(scope);
  const group = await dbGetAccessGroup(deps.db, groupId);
  return group ? { status: "ok", value: group } : notFound("group");
}

export async function listAccessGroupMembers(
  deps: Deps,
  scope: AuthorizationScope,
  groupId: string,
  opts: { includeRevoked: boolean },
): Promise<Outcome<AccessGroupMember[]>> {
  requireAdmin(scope);
  return withGroup(deps, groupId, async () => ({
    status: "ok",
    value: await listGroupMembers(deps.db, groupId, opts),
  }));
}

export async function addAccessGroupMember(
  deps: Deps,
  scope: AuthorizationScope,
  input: { groupId: string; userId: string; actor: string },
): Promise<Outcome<AccessGroupMember>> {
  requireAdmin(scope);
  return withGroup(deps, input.groupId, async () => {
    const member = await grantGroupMembership(deps.db, {
      groupId: input.groupId,
      userId: input.userId,
      grantedBy: input.actor,
    });
    deps.logger.info(
      {
        groupId: input.groupId,
        userId: input.userId,
        actor: input.actor,
        marker: "access_group.member_added",
      },
      "access group member added",
    );
    return { status: "ok", value: member };
  });
}

export async function removeAccessGroupMember(
  deps: Deps,
  scope: AuthorizationScope,
  input: { groupId: string; userId: string; actor: string },
): Promise<Outcome<null>> {
  requireAdmin(scope);
  return withGroup(deps, input.groupId, async () => {
    const revoked = await revokeGroupMembership(deps.db, {
      groupId: input.groupId,
      userId: input.userId,
      revokedBy: input.actor,
    });
    if (!revoked) return notFound("membership");
    deps.logger.info(
      {
        groupId: input.groupId,
        userId: input.userId,
        actor: input.actor,
        marker: "access_group.member_removed",
      },
      "access group member removed",
    );
    return { status: "ok", value: null };
  });
}

export async function listAccessGroupSources(
  deps: Deps,
  scope: AuthorizationScope,
  groupId: string,
  opts: { includeRevoked: boolean },
): Promise<Outcome<GroupSourceGrantView[]>> {
  requireAdmin(scope);
  return withGroup(deps, groupId, async () => ({
    status: "ok",
    value: await listGroupSources(deps.db, groupId, opts),
  }));
}

export async function grantAccessGroupSource(
  deps: Deps,
  scope: AuthorizationScope,
  input: { groupId: string; sourceId: string; actor: string },
): Promise<Outcome<{ grant: AccessGroupSourceGrant; created: boolean }>> {
  requireAdmin(scope);
  return withGroup(deps, input.groupId, async () => {
    if (!(await getSource(deps.db, input.sourceId))) return notFound("source");
    const result = await grantGroupSource(deps.db, {
      groupId: input.groupId,
      sourceId: input.sourceId,
      grantedBy: input.actor,
    });
    deps.logger.info(
      {
        groupId: input.groupId,
        sourceId: input.sourceId,
        actor: input.actor,
        created: result.created,
        marker: "access_group.source_granted",
      },
      "access group source granted",
    );
    return { status: "ok", value: result };
  });
}

export async function revokeAccessGroupSource(
  deps: Deps,
  scope: AuthorizationScope,
  input: { groupId: string; sourceId: string; actor: string },
): Promise<Outcome<null>> {
  requireAdmin(scope);
  return withGroup(deps, input.groupId, async () => {
    const revoked = await revokeGroupSource(deps.db, {
      groupId: input.groupId,
      sourceId: input.sourceId,
      revokedBy: input.actor,
    });
    if (!revoked) return notFound("grant");
    deps.logger.info(
      {
        groupId: input.groupId,
        sourceId: input.sourceId,
        actor: input.actor,
        marker: "access_group.source_revoked",
      },
      "access group source revoked",
    );
    return { status: "ok", value: null };
  });
}
