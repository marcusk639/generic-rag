import { RagError } from "./errors.js";

// ============================================================================
// Per-document access lists (D-39).
//
// A document in `document` ACL mode is served only to a caller whose
// principals intersect the document's stored entries. Principal strings are
// `user:<oid>`, `group:<oid>` and `tenant:<tenantId>`, all lower-cased GUIDs;
// `tenant:` stands for "everyone in the tenant except external users". The
// helpers below are the only way to build one, so a SharePoint login name, a
// UPN or a display name can never become a principal.
// ============================================================================

/**
 * What a connector learned about a document's access list. Fail-closed by
 * construction: only `resolved` carries principals. A permission read that
 * failed, timed out or met an unmappable grant is `unreadable`, which stores
 * the document in `document` mode with zero entries (visible to no scoped
 * caller), never as "no restrictions".
 */
export type AclReading =
  | { kind: "resolved"; principals: string[] }
  /** `reason` is a short code for logs and audit; never document content. */
  | { kind: "unreadable"; reason: string };

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PRINCIPAL =
  /^(user|group|tenant):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function guid(kind: string, value: string): string {
  if (!GUID.test(value)) {
    throw new TypeError(`${kind} principal requires a GUID object id`);
  }
  return value.toLowerCase();
}

/** `user:<oid>` for an Entra user object id. Throws on a non-GUID. */
export function userPrincipal(oid: string): string {
  return `user:${guid("user", oid)}`;
}

/** `group:<oid>` for an Entra group object id. Throws on a non-GUID. */
export function groupPrincipal(oid: string): string {
  return `group:${guid("group", oid)}`;
}

/** `tenant:<tid>`: every member of the tenant, excluding guests. */
export function tenantPrincipal(tenantId: string): string {
  return `tenant:${guid("tenant", tenantId)}`;
}

/** True only for a principal string in its canonical (lower-cased) form. */
export function isAclPrincipal(value: string): boolean {
  return PRINCIPAL.test(value);
}

/** Directory facts about a caller, resolved server-side (never token claims). */
export interface CallerDirectoryFacts {
  /** Transitive group object ids (every page, so past the 200-group claim cap). */
  groupIds: string[];
  /** False for guests (`userType` Guest): they get no `tenant:` principal. */
  tenantMember: boolean;
  tenantId: string;
  /**
   * When the directory was read (epoch ms). A cached answer keeps its read's
   * time, so a holder of these facts (an MCP session) ages from the read, not
   * from when it asked.
   */
  resolvedAt: number;
}

/**
 * Resolves a caller's directory facts. Implementations must throw
 * `GroupResolutionError` when the directory cannot be read, never return a
 * guessed or partial answer.
 */
export interface GroupResolver {
  resolve(oid: string): Promise<CallerDirectoryFacts>;
}

/**
 * The directory could not be read; the request fails (HTTP 503), closed. A
 * `RagError` (code `GROUP_RESOLUTION_FAILED`) so the API error handler and the
 * MCP tool guard map it like any other server fault: a fixed client message,
 * never the Graph response.
 */
export class GroupResolutionError extends RagError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, "GROUP_RESOLUTION_FAILED", options?.cause);
    this.name = "GroupResolutionError";
  }
}
