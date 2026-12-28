import { DENY_ALL_SCOPE, type AuthorizationScope } from "@rag/core";
import { resolveAuthorizationScope, type AuditCaller } from "@rag/services";
import type { FastifyRequest } from "fastify";

/** One resolution per request: a route that reads the scope twice gets one answer. */
const resolved = new WeakMap<FastifyRequest, Promise<AuthorizationScope>>();

/**
 * Derive the MANDATORY retrieval authorization scope from the authenticated
 * request's principal. Centralized so every route resolves it identically and
 * the fail-closed default is applied everywhere: no principal is
 * `DENY_ALL_SCOPE`. Per-document ACL principals (D-39) come from
 * `resolveAuthorizationScope` with the deployment's group resolver
 * (`request.server.groupResolver`, absent while ACL_ENFORCEMENT is off), a
 * consumer's knowledge base and an OIDC user's own grants
 * (`request.server.scopeExtras`).
 * Rejects with `GroupResolutionError` (503) when the directory cannot be read.
 */
export function scopeFromRequest(
  request: FastifyRequest,
): Promise<AuthorizationScope> {
  const principal = request.principal;
  if (!principal) return Promise.resolve(DENY_ALL_SCOPE);
  let scope = resolved.get(request);
  if (!scope) {
    scope = resolveAuthorizationScope(principal, {
      ...request.server.scopeExtras,
      groupResolver: request.server.groupResolver,
    });
    resolved.set(request, scope);
  }
  return scope;
}

/**
 * The consumer whose generation prompt applies — from the VERIFIED principal
 * only. Never read a consumer id from the body, query or headers: whoever
 * holds a credential could otherwise run under another consumer's prompt.
 */
export function consumerIdFromRequest(request: FastifyRequest): string | null {
  return request.principal?.consumerId ?? null;
}

// "mcp" is intentionally excluded: that channel value is written only by the
// MCP app, never via a client-supplied header on this HTTP API. Allowing it
// here would let an external caller spoof X-RAG-Channel: mcp and corrupt the
// compliance audit log's transport attribution.
// Note: `channel` is caller-asserted for api/teams/web — those surfaces present
// the same shared-secret-minted scope token, so the API cannot distinguish one
// BFF from another; the header is audit attribution, not authentication.
const KNOWN_CHANNELS: ReadonlySet<string> = new Set(["api", "teams", "web"]);

function channelFromRequest(request: FastifyRequest): AuditCaller["channel"] {
  const raw = request.headers["x-rag-channel"];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return (
    value && KNOWN_CHANNELS.has(value) ? value : "api"
  ) as AuditCaller["channel"];
}

/** Who `audit_log` records this retrieval for. */
export function callerFromRequest(request: FastifyRequest): AuditCaller {
  return {
    principal: request.principal ?? null,
    channel: channelFromRequest(request),
  };
}
