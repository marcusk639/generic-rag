import type { Session } from "next-auth";
import { isUserInGroup } from "./graph-client";

/**
 * Determines whether the signed-in user is a member of the `RAG-Admins`
 * security group — the single source of truth for who can manage client
 * access grants. Handles Entra ID's "groups overage" case: when a user
 * belongs to too many groups, the ID token omits inline group values
 * entirely (`hasGroupsOverage: true`) and membership must instead be
 * confirmed via a direct Microsoft Graph call.
 */
export async function isAdmin(session: Session): Promise<boolean> {
  const adminGroupId = process.env.RAG_ADMINS_GROUP_ID;
  if (!adminGroupId) return false;

  if (session.hasGroupsOverage) {
    try {
      return await isUserInGroup(session.oid, adminGroupId);
    } catch (e) {
      // Without Graph credentials (msGraph off) or on a Graph outage, fail closed instead of erroring the page.
      console.warn(
        "admin check denied: groups overage and the Graph membership check failed",
        e instanceof Error ? e.message : String(e),
      );
      return false;
    }
  }
  return (session.groups ?? []).includes(adminGroupId);
}
