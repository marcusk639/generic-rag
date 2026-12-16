import {
  DENY_ALL_SCOPE,
  principalToScope,
  type AuthorizationScope,
} from "@rag/core";
import type { AuditCaller } from "@rag/services";
import type { FastifyRequest } from "fastify";

/**
 * Derive the MANDATORY retrieval authorization scope from the authenticated
 * request's principal. Centralized so /search and /ask cannot diverge, and so
 * the fail-closed default is applied identically at both call sites.
 */
export function scopeFromRequest(request: FastifyRequest): AuthorizationScope {
  return request.principal
    ? principalToScope(request.principal)
    : DENY_ALL_SCOPE;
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
