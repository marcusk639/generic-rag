import { createHash } from "node:crypto";
import { parseConfiguredConsumerId } from "./consumer-id.js";

/**
 * Per-principal source-id access control — the CONFIDENTIALITY boundary for
 * this corpus.
 *
 * This RAG system indexes an organization's confidential corpus: client
 * emails, financial records, customer contracts. Different staff are
 * walled off from customers they don't work with. Historically ANY valid API/MCP token could read
 * the ENTIRE corpus (docs/architecture/ARCHITECTURE.md: "Not a permission/ACL system"). That is a
 * confidentiality incident waiting to happen.
 *
 * This module is the PURE core of the fix:
 *   - A `Principal` is the resolved identity behind a bearer token.
 *   - An `AuthorizationScope` is the MANDATORY enforcement input threaded into
 *     `Retriever.search` / `hybridSearch`. It is NOT optional — a route cannot
 *     "forget" it, because `search` requires it as a positional argument.
 *   - `effectiveSourceFilter` computes the actual source-id set the SQL must
 *     restrict to: the caller's optional convenience filter ANDed with the
 *     enforced set, with admin-bypass and empty-set-fail-closed semantics.
 *
 * MVP storage: config/env-driven (no DB table/migration). The shape is kept
 * structured so a DB-backed principal store can replace `resolvePrincipal`
 * later without touching the enforcement path.
 *
 * ── DEFAULT-FOR-UNSCOPED-TOKENS POLICY (READ THIS) ─────────────────────────
 * A plain token in `API_TOKENS` resolves to an **ADMIN / all-access** principal,
 * preserving the pre-ACL behavior for existing deployments (backward-compatible,
 * NOT a breaking change). Scoping is OPT-IN via the new `API_PRINCIPALS` config:
 * any token listed there is ENFORCED to its `allowedSourceIds` and CANNOT see
 * anything else — even if the same string also appears in `API_TOKENS`
 * (scoped wins; least privilege). To wall off staff, give them `API_PRINCIPALS`
 * tokens and reserve `API_TOKENS` for admin/service callers.
 */

/**
 * Resolved identity behind a bearer token.
 *   - `admin`  — unrestricted; sees the whole corpus.
 *   - `scoped` — enforced to exactly `allowedSourceIds`. An empty list means
 *     "may read NOTHING" (fail closed), never "everything".
 *
 * `subject` (scoped only) is the verified per-user directory object id: the
 * AAD oid from a BFF-asserted scope-assertion JWT's `sub` claim
 * (`InternalScopeAuthProvider`) or an OIDC token's `oid` claim. Static scoped
 * tokens omit it. It carries per-user attribution into `audit_log`, and it is
 * the identity per-document ACLs (D-39) resolve groups for
 * (`resolveAuthorizationScope` in `@rag/services`); the enforced source-id
 * set is unchanged by its presence or absence.
 *
 * `sharedScope` (scoped only) marks a credential that stands for several
 * people at once (a Teams channel). Such a caller never gets document-level
 * principals: it sees only `source`-mode documents.
 *
 * `directoryGrants` (scoped only) marks a caller whose `subject` an identity
 * provider verified as a directory user (OIDC, including an agent's
 * on-behalf-of token). When the deployment enables it, the user's own access
 * grants (access groups and direct assignments, as the web app reads them)
 * are added to `allowedSourceIds` at scope resolution. Static and
 * scope-assertion tokens never carry it: their source list is already final.
 */
export type Principal =
  | ({
      kind: "admin";
      /**
       * May create, replace and revoke consumer prompts. Set ONLY for an
       * `API_PRINCIPALS` entry with `isAdmin && canManagePrompts`, or an OIDC
       * admin carrying an `OIDC_PROMPT_ADMIN_CLAIMS` value. Read it through
       * `canManagePrompts()`, which also refuses it on a non-admin principal.
       */
      canManagePrompts?: boolean;
      /**
       * May write the sensitivity-label catalogue, the label policy and a
       * source's label. Set ONLY for an `API_PRINCIPALS` entry with
       * `isAdmin && canManageLabels`, or an OIDC admin carrying an
       * `OIDC_LABEL_ADMIN_CLAIMS` value. Read it through `canManageLabels()`.
       */
      canManageLabels?: boolean;
      /**
       * May write the protected-term lists (SCREEN_PROVIDER=protected-terms).
       * Set ONLY for an `API_PRINCIPALS` entry with
       * `isAdmin && canManageProtectedTerms`, or an OIDC admin carrying an
       * `OIDC_PROTECTED_TERMS_ADMIN_CLAIMS` value. Read it through
       * `canManageProtectedTerms()`.
       */
      canManageProtectedTerms?: boolean;
    } & PrincipalIdentity)
  | ({
      kind: "scoped";
      allowedSourceIds: string[];
      subject?: string;
      sharedScope?: true;
      directoryGrants?: true;
    } & PrincipalIdentity);

/**
 * Identity carried by both principal kinds. Neither field affects retrieval
 * scope.
 *
 * - `consumerId` — the calling application whose generation prompt applies
 *   (see `consumer-id.ts`). Derived only from the verified credential.
 * - `actor` — who is acting, for write attribution (`created_by` /
 *   `revoked_by`): an `API_PRINCIPALS` label, a static-token fingerprint, or
 *   `oidc:<oid|sub>`. Never the credential itself.
 * - `canManageOwnPrompt` — a client admin: may manage the prompt of its own
 *   `consumerId` and no other. Set only alongside a `consumerId`, by an
 *   `API_PRINCIPALS` entry or an `OIDC_CONSUMER_PROMPT_ADMIN_CLAIMS` value.
 *   Read it through `canManagePromptsFor()`.
 */
export interface PrincipalIdentity {
  consumerId?: string;
  actor?: string;
  canManageOwnPrompt?: boolean;
}

/**
 * Whether `principal` may write consumer prompts. The capability only counts
 * on an admin principal, so a scoped object carrying the flag (a bug, or a
 * future provider that sets it carelessly) is still refused.
 */
export function canManagePrompts(
  principal: Principal | null | undefined,
): boolean {
  return principal?.kind === "admin" && principal.canManagePrompts === true;
}

/**
 * Whether `principal` may write sensitivity labels and the label policy. Like
 * `canManagePrompts`, the flag only counts on an admin principal.
 */
export function canManageLabels(
  principal: Principal | null | undefined,
): boolean {
  return principal?.kind === "admin" && principal.canManageLabels === true;
}

/**
 * Whether `principal` may write the protected-term lists. Like
 * `canManageLabels`, the flag only counts on an admin principal.
 */
export function canManageProtectedTerms(
  principal: Principal | null | undefined,
): boolean {
  return (
    principal?.kind === "admin" && principal.canManageProtectedTerms === true
  );
}

/**
 * Whether `principal` may manage the prompt of `consumerId`: a global prompt
 * admin (any consumer), or a client admin whose own `consumerId` is exactly
 * this one. A client admin with no `consumerId` reaches nothing.
 */
export function canManagePromptsFor(
  principal: Principal | null | undefined,
  consumerId: string,
): boolean {
  if (canManagePrompts(principal)) return true;
  return (
    principal?.canManageOwnPrompt === true &&
    principal.consumerId !== undefined &&
    principal.consumerId === consumerId
  );
}

/**
 * A stable, non-reversible label for a static token, used as the `actor` when
 * an entry has no `label`. 48 bits of SHA-256 — enough to tell tokens apart in
 * an audit column, too little to be useful as a credential.
 */
export function tokenFingerprint(token: string): string {
  return `token:${createHash("sha256").update(token).digest("hex").slice(0, 12)}`;
}

/**
 * The MANDATORY enforcement input for retrieval.
 *   - `enforcedSourceIds: null`   => admin / unrestricted (no WHERE restriction).
 *   - `enforcedSourceIds: []`     => fail closed (zero rows).
 *   - `enforcedSourceIds: [...]`  => results MUST be within this set.
 *
 * `aclPrincipals` is the per-document boundary (D-39), applied on top:
 *   - `null`  => admin: no document-level filter.
 *   - `[]`    => only `source`-mode documents (a caller with no resolved
 *                identity, such as a static scoped token).
 *   - `[...]` => also `document`-mode documents granted to one of these
 *                `user:` / `group:` / `tenant:` principals.
 * Read it through `enforcedAclPrincipals`, which refuses `null` on a
 * source-scoped scope.
 */
export interface AuthorizationScope {
  /** `null` === admin/unrestricted. `[]` === fail closed (no results). */
  enforcedSourceIds: string[] | null;
  /** `null` === admin (no document filter). `[]` === source-mode documents only. */
  aclPrincipals: string[] | null;
}

/** The unrestricted (admin) scope — explicit, for stdio/local/trusted callers. */
export const ADMIN_SCOPE: AuthorizationScope = {
  enforcedSourceIds: null,
  aclPrincipals: null,
};

/**
 * The deny-all / fail-closed scope — distinct from ADMIN_SCOPE (null). An empty
 * `enforcedSourceIds` means "may read NOTHING" (zero rows), the safe failure for
 * a confidentiality boundary when no principal resolves.
 */
export const DENY_ALL_SCOPE: AuthorizationScope = {
  enforcedSourceIds: [],
  aclPrincipals: [],
};

/**
 * The principal set every read path hands to the per-document ACL filter.
 * `null` (no document filter) only for a scope that is admin at the source
 * level too: a source-scoped scope carrying `aclPrincipals: null` is
 * incoherent (`principalToScope` never builds one), and fails closed to `[]`
 * rather than inheriting the admin's bypass.
 */
export function enforcedAclPrincipals(
  scope: AuthorizationScope,
): string[] | null {
  if (scope.enforcedSourceIds === null) return scope.aclPrincipals;
  return scope.aclPrincipals ?? [];
}

/** A single scoped-principal entry from the `API_PRINCIPALS` config. */
export interface ScopedPrincipalConfig {
  token: string;
  allowedSourceIds: string[];
  /**
   * Explicit admin grant. When true, this token resolves to an `admin`
   * (all-corpus) principal regardless of `allowedSourceIds`. This is the ONLY
   * way to get admin once `enforceScoping` is on, so admin is always a
   * deliberate, auditable choice rather than a silent default.
   */
  isAdmin?: boolean;
  /** May write consumer prompts. Requires `isAdmin: true` (checked at parse). */
  canManagePrompts?: boolean;
  /** May write labels and the label policy. Requires `isAdmin: true` (checked at parse). */
  canManageLabels?: boolean;
  /** May write protected-term lists. Requires `isAdmin: true` (checked at parse). */
  canManageProtectedTerms?: boolean;
  /**
   * Client admin: may write the prompt of its own `consumerId` only. Requires
   * `consumerId` (checked at parse); does not require `isAdmin`.
   */
  canManageOwnPrompt?: boolean;
  /** The consumer this token's calls act as (see `consumer-id.ts`). */
  consumerId?: string;
  /** Human-readable name recorded as the write `actor`. */
  label?: string;
}

/** Printable, single-line, 1–128 characters. */
const LABEL_PATTERN = /^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]{1,128}$/u;

/**
 * Parse the `API_PRINCIPALS` env value (a JSON array of
 * `{ token, allowedSourceIds: string[] }`) into a typed list.
 *
 * Fails LOUDLY on malformed input so a misconfiguration is caught at startup
 * rather than silently degrading to "no scoping" (which would re-open the leak).
 * An absent/blank value is valid and yields `[]` (no scoped principals).
 */
export function parsePrincipalsConfig(
  raw: string | undefined,
): ScopedPrincipalConfig[] {
  if (!raw || raw.trim().length === 0) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `API_PRINCIPALS is not valid JSON: ${(err as Error).message}. ` +
        `Expected a JSON array of {"token": string, "allowedSourceIds": string[]}.`,
    );
  }

  if (!Array.isArray(parsed)) {
    throw new Error(
      `API_PRINCIPALS must be a JSON array of ` +
        `{"token": string, "allowedSourceIds": string[]}.`,
    );
  }

  const principals = parsed.map((entry, i) => {
    if (
      typeof entry !== "object" ||
      entry === null ||
      typeof (entry as Record<string, unknown>).token !== "string" ||
      !Array.isArray((entry as Record<string, unknown>).allowedSourceIds) ||
      !(entry as ScopedPrincipalConfig).allowedSourceIds.every(
        (s) => typeof s === "string",
      )
    ) {
      throw new Error(
        `API_PRINCIPALS[${i}] is invalid: each entry must be ` +
          `{"token": string, "allowedSourceIds": string[]}.`,
      );
    }
    const e = entry as Record<string, unknown>;
    if (e.isAdmin !== undefined && typeof e.isAdmin !== "boolean") {
      throw new Error(
        `API_PRINCIPALS[${i}].isAdmin must be a boolean when present.`,
      );
    }
    if (
      e.canManagePrompts !== undefined &&
      typeof e.canManagePrompts !== "boolean"
    ) {
      throw new Error(
        `API_PRINCIPALS[${i}].canManagePrompts must be a boolean when present.`,
      );
    }
    if (e.canManagePrompts === true && e.isAdmin !== true) {
      throw new Error(
        `API_PRINCIPALS[${i}]: canManagePrompts requires isAdmin: true — ` +
          `only admin principals may write consumer prompts.`,
      );
    }
    if (
      e.canManageLabels !== undefined &&
      typeof e.canManageLabels !== "boolean"
    ) {
      throw new Error(
        `API_PRINCIPALS[${i}].canManageLabels must be a boolean when present.`,
      );
    }
    if (e.canManageLabels === true && e.isAdmin !== true) {
      throw new Error(
        `API_PRINCIPALS[${i}]: canManageLabels requires isAdmin: true — ` +
          `only admin principals may change sensitivity labels.`,
      );
    }
    if (
      e.canManageProtectedTerms !== undefined &&
      typeof e.canManageProtectedTerms !== "boolean"
    ) {
      throw new Error(
        `API_PRINCIPALS[${i}].canManageProtectedTerms must be a boolean when present.`,
      );
    }
    if (e.canManageProtectedTerms === true && e.isAdmin !== true) {
      throw new Error(
        `API_PRINCIPALS[${i}]: canManageProtectedTerms requires isAdmin: true — ` +
          `only admin principals may change protected-term lists.`,
      );
    }
    if (
      e.canManageOwnPrompt !== undefined &&
      typeof e.canManageOwnPrompt !== "boolean"
    ) {
      throw new Error(
        `API_PRINCIPALS[${i}].canManageOwnPrompt must be a boolean when present.`,
      );
    }
    if (
      e.label !== undefined &&
      (typeof e.label !== "string" || !LABEL_PATTERN.test(e.label))
    ) {
      throw new Error(
        `API_PRINCIPALS[${i}].label must be a single-line string of 1–128 characters.`,
      );
    }
    const consumerId = parseConfiguredConsumerId(
      e.consumerId,
      `API_PRINCIPALS[${i}]`,
    );
    if (e.canManageOwnPrompt === true && consumerId === undefined) {
      throw new Error(
        `API_PRINCIPALS[${i}]: canManageOwnPrompt requires a consumerId — ` +
          `a client admin manages its own consumer's prompt and no other.`,
      );
    }
    return {
      token: e.token as string,
      allowedSourceIds: e.allowedSourceIds as string[],
      ...(e.isAdmin === true ? { isAdmin: true } : {}),
      ...(e.canManagePrompts === true ? { canManagePrompts: true } : {}),
      ...(e.canManageLabels === true ? { canManageLabels: true } : {}),
      ...(e.canManageProtectedTerms === true
        ? { canManageProtectedTerms: true }
        : {}),
      ...(e.canManageOwnPrompt === true ? { canManageOwnPrompt: true } : {}),
      ...(consumerId !== undefined ? { consumerId } : {}),
      ...(e.label !== undefined ? { label: e.label as string } : {}),
    };
  });

  // Fail LOUDLY on a duplicate token. A repeated token is a silent footgun on a
  // security-config surface: only the first entry would ever win in
  // `resolvePrincipal`, so the second `allowedSourceIds` is silently ignored —
  // an admin who pastes the same token under two different scopes would not be
  // warned. Catch it at startup instead.
  const seen = new Set<string>();
  principals.forEach((p, i) => {
    if (seen.has(p.token)) {
      throw new Error(
        `API_PRINCIPALS contains a duplicate token (entry ${i}). ` +
          `Each token must appear at most once.`,
      );
    }
    seen.add(p.token);
  });

  return principals;
}

/**
 * Resolve a presented bearer token to a `Principal`, or `null` if the token is
 * unknown (caller should respond 401).
 *
 * Resolution order enforces LEAST PRIVILEGE: a token present in BOTH the scoped
 * list and the admin list resolves to its SCOPED principal — scoping wins.
 * Token comparison here is plain equality; the constant-time check that the
 * token is valid at all already happened in the auth layer. (We keep this pure
 * and synchronous so it's trivially testable and DB-swappable later.)
 *
 * NOTE: callers SHOULD still verify the token via the constant-time allow-list
 * BEFORE calling this; this function only maps a known-valid token to its scope.
 */
export function resolvePrincipal(
  token: string,
  adminTokens: readonly string[],
  scopedPrincipals: readonly ScopedPrincipalConfig[],
  opts?: { enforceScoping?: boolean },
): Principal | null {
  const scoped = scopedPrincipals.find((p) => p.token === token);
  if (scoped) {
    const identity = {
      ...(scoped.consumerId !== undefined
        ? { consumerId: scoped.consumerId }
        : {}),
      actor: scoped.label ?? tokenFingerprint(token),
      // Only alongside a consumerId: parse already refused it otherwise; this
      // re-check stops a hand-built entry from carrying an empty grant.
      ...(scoped.canManageOwnPrompt === true && scoped.consumerId !== undefined
        ? { canManageOwnPrompt: true }
        : {}),
    };
    // An explicit `isAdmin` principal is the only way to get admin once scoping
    // enforcement is on; otherwise the entry is enforced to its source set.
    // The prompt capability rides only on admin (parse already refused it
    // elsewhere; `isAdmin` is re-checked here so a hand-built entry cannot
    // smuggle it onto a scoped principal).
    return scoped.isAdmin
      ? {
          kind: "admin",
          ...identity,
          ...(scoped.canManagePrompts === true
            ? { canManagePrompts: true }
            : {}),
          ...(scoped.canManageLabels === true ? { canManageLabels: true } : {}),
          ...(scoped.canManageProtectedTerms === true
            ? { canManageProtectedTerms: true }
            : {}),
        }
      : {
          kind: "scoped",
          allowedSourceIds: scoped.allowedSourceIds,
          ...identity,
        };
  }
  if (adminTokens.includes(token)) {
    // Plain `API_TOKENS` tokens are admin for backward compatibility. With
    // scoping enforcement on, they authenticate but resolve to deny-all — admin
    // must be granted explicitly via an `isAdmin` principal. They never carry
    // a consumerId or the prompt capability.
    const actor = tokenFingerprint(token);
    return opts?.enforceScoping
      ? { kind: "scoped", allowedSourceIds: [], actor }
      : { kind: "admin", actor };
  }
  return null;
}

/**
 * The enforced source-id set for a principal.
 *   - admin  => `null` (unrestricted).
 *   - scoped => its `allowedSourceIds` (possibly `[]` => fail closed).
 */
export function computeEnforcedSourceIds(
  principal: Principal,
): string[] | null {
  return principal.kind === "admin" ? null : principal.allowedSourceIds;
}

/**
 * Convert a principal into the `AuthorizationScope` threaded into retrieval.
 * Synchronous, so it cannot resolve directory groups: every scoped principal
 * gets `aclPrincipals: []` (source-mode documents only), subject or not.
 * An async resolver (B3, `@rag/services` `resolveAuthorizationScope`) fills
 * the principal set in.
 */
export function principalToScope(principal: Principal): AuthorizationScope {
  return {
    enforcedSourceIds: computeEnforcedSourceIds(principal),
    aclPrincipals: principal.kind === "admin" ? null : [],
  };
}

/**
 * Compute the EFFECTIVE source-id filter the SQL must apply, given the caller's
 * optional convenience filter and the principal's enforced set.
 *
 *   enforced = null (admin):
 *     - no caller filter   => null   (no restriction)
 *     - caller filter [..] => the caller filter (admin may narrow at will)
 *   enforced = [..] (scoped):
 *     - no caller filter   => the enforced set
 *     - caller filter [..] => intersection(caller, enforced)  (narrow within scope)
 *   enforced = [] (scoped, empty):
 *     - always []          => fail closed, zero rows
 *
 * The caller filter can only ever NARROW within the enforced set; it can never
 * widen beyond it. A disjoint caller filter yields `[]` (zero rows), not an
 * error — the caller simply asked for sources they cannot see.
 *
 * Returns `null` only for the genuine admin-unrestricted case. Any non-null
 * array is passed verbatim to `hybridSearch`'s mandatory `enforcedSourceIds`.
 */
/**
 * Pure per-document scope check for the FETCH-BY-ID boundaries (REST
 * `GET /documents/:id`, the MCP `get_document` tool, and the `documents://{id}`
 * resource). Unlike `effectiveSourceFilter` (which narrows a search's WHERE
 * clause), this answers a single yes/no: may THIS principal read a document
 * that belongs to `sourceId`?
 *
 *   - `enforcedSourceIds === null` (admin / unrestricted) => ALWAYS allowed.
 *   - `enforcedSourceIds === []`   (fail closed)           => NOTHING allowed.
 *   - `enforcedSourceIds === [..]` (scoped)                => allowed only when
 *     `sourceId` is in the set.
 *
 * Callers MUST treat a `false` result as NOT FOUND (return the same response a
 * genuinely-missing id returns) so a forbidden document is indistinguishable
 * from one that does not exist — never reveal its existence or its source.
 */
export function isSourceAllowed(
  scope: AuthorizationScope,
  sourceId: string,
): boolean {
  // Admin / unrestricted sees everything.
  if (scope.enforcedSourceIds === null) return true;
  // Scoped (including the empty fail-closed set): allowed iff in the set.
  return scope.enforcedSourceIds.includes(sourceId);
}

export function effectiveSourceFilter(
  callerSourceIds: readonly string[] | undefined,
  enforcedSourceIds: readonly string[] | null,
): string[] | null {
  // Admin / unrestricted: the caller's optional filter (if any) is the only
  // restriction, and absent means "search everything".
  if (enforcedSourceIds === null) {
    return callerSourceIds ? [...callerSourceIds] : null;
  }

  // Scoped. Empty enforced set => fail closed regardless of caller input.
  if (enforcedSourceIds.length === 0) return [];

  const enforcedSet = new Set(enforcedSourceIds);

  // No caller filter => the full enforced set.
  if (!callerSourceIds) return [...enforcedSourceIds];

  // Caller filter => intersection (narrow within scope; never widen).
  return callerSourceIds.filter((id) => enforcedSet.has(id));
}
