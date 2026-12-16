"use server";

import { auth } from "@/lib/auth";
import { isAdmin } from "@/lib/admin-check";
import { resolveOidByEmail } from "@/lib/graph-client";
import { getWebDb } from "@/lib/db";
import {
  getAccessGroup,
  grantGroupMembership,
  grantSourceAccess,
  revokeGroupMembership,
  revokeSourceAccess,
  listGroupMembershipHistoryForUser,
  listSourceAssignmentHistoryForStaff,
  type GroupMembershipHistoryRow,
  type StaffSourceAssignmentHistoryRow,
} from "@rag/db";

export type ActionResult = { ok: true } | { ok: false; error: string };

export type HistoryActionResult =
  | { ok: true; history: GroupMembershipHistoryRow[] }
  | { ok: false; error: string };

export type SourceHistoryActionResult =
  | { ok: true; history: StaffSourceAssignmentHistoryRow[] }
  | { ok: false; error: string };

/**
 * Every action re-checks admin membership server-side, in addition to
 * whatever page-level gating exists — a server action is a public,
 * independently-callable HTTP endpoint under the hood, so it must not rely
 * solely on the calling page having hidden a button.
 */
async function requireAdmin(): Promise<
  { ok: true; oid: string } | { ok: false; error: string }
> {
  const session = await auth();
  if (!session?.oid) return { ok: false, error: "Unauthenticated" };
  if (!(await isAdmin(session))) return { ok: false, error: "Forbidden" };
  return { ok: true, oid: session.oid };
}

export async function grantAccessAction(
  formData: FormData,
): Promise<ActionResult> {
  const gate = await requireAdmin();
  if (!gate.ok) return gate;

  const email = String(formData.get("email") ?? "");
  const groupId = String(formData.get("groupId") ?? "");
  if (!email || !groupId) {
    return { ok: false, error: "Email and access group are required." };
  }

  const targetOid = await resolveOidByEmail(email);
  if (!targetOid) {
    return { ok: false, error: `No Entra ID user found for ${email}` };
  }

  // The membership's foreign key would refuse an unknown group anyway; check
  // first so the admin sees a message instead of a server error.
  if (!(await getAccessGroup(getWebDb(), groupId))) {
    return { ok: false, error: "Unknown access group." };
  }

  await grantGroupMembership(getWebDb(), {
    userId: targetOid,
    groupId,
    grantedBy: gate.oid,
  });
  return { ok: true };
}

export async function revokeAccessAction(
  formData: FormData,
): Promise<ActionResult> {
  const gate = await requireAdmin();
  if (!gate.ok) return gate;

  const email = String(formData.get("email") ?? "");
  const groupId = String(formData.get("groupId") ?? "");
  if (!email || !groupId) {
    return { ok: false, error: "Email and access group are required." };
  }

  const targetOid = await resolveOidByEmail(email);
  if (!targetOid) {
    return { ok: false, error: `No Entra ID user found for ${email}` };
  }

  const revoked = await revokeGroupMembership(getWebDb(), {
    userId: targetOid,
    groupId,
    revokedBy: gate.oid,
  });
  if (!revoked) {
    return {
      ok: false,
      error: `${email} has no active membership in that group.`,
    };
  }
  return { ok: true };
}

export async function getHistoryAction(
  email: string,
): Promise<HistoryActionResult> {
  const gate = await requireAdmin();
  if (!gate.ok) return { ok: false, error: gate.error };

  if (!email) {
    return { ok: false, error: "Email is required." };
  }

  const targetOid = await resolveOidByEmail(email);
  if (!targetOid) {
    return {
      ok: false,
      error: `No Entra ID user found for ${email}`,
    };
  }
  const history = await listGroupMembershipHistoryForUser(
    getWebDb(),
    targetOid,
  );
  return { ok: true, history };
}

export async function grantSourceAccessAction(
  formData: FormData,
): Promise<ActionResult> {
  const gate = await requireAdmin();
  if (!gate.ok) return gate;

  const email = String(formData.get("email") ?? "");
  const sourceId = String(formData.get("sourceId") ?? "");
  if (!email || !sourceId) {
    return { ok: false, error: "Email and source are required." };
  }

  const targetOid = await resolveOidByEmail(email);
  if (!targetOid) {
    return { ok: false, error: `No Entra ID user found for ${email}` };
  }

  await grantSourceAccess(getWebDb(), {
    userId: targetOid,
    sourceId,
    grantedBy: gate.oid,
  });
  return { ok: true };
}

export async function revokeSourceAccessAction(
  formData: FormData,
): Promise<ActionResult> {
  const gate = await requireAdmin();
  if (!gate.ok) return gate;

  const email = String(formData.get("email") ?? "");
  const sourceId = String(formData.get("sourceId") ?? "");
  if (!email || !sourceId) {
    return { ok: false, error: "Email and source are required." };
  }

  const targetOid = await resolveOidByEmail(email);
  if (!targetOid) {
    return { ok: false, error: `No Entra ID user found for ${email}` };
  }

  await revokeSourceAccess(getWebDb(), { userId: targetOid, sourceId });
  return { ok: true };
}

export async function getSourceHistoryAction(
  email: string,
): Promise<SourceHistoryActionResult> {
  const gate = await requireAdmin();
  if (!gate.ok) return { ok: false, error: gate.error };

  if (!email) {
    return { ok: false, error: "Email is required." };
  }

  const targetOid = await resolveOidByEmail(email);
  if (!targetOid) {
    return {
      ok: false,
      error: `No Entra ID user found for ${email}`,
    };
  }
  const history = await listSourceAssignmentHistoryForStaff(
    getWebDb(),
    targetOid,
  );
  return { ok: true, history };
}
