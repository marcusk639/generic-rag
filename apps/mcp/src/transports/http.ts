import { randomUUID } from "node:crypto";
import express, {
  type NextFunction,
  type Request,
  type Response,
} from "express";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import {
  DENY_ALL_SCOPE,
  GroupResolutionError,
  type AuthProvider,
  type AuthorizationScope,
  type GroupResolver,
  type Principal,
} from "@rag/core";
import {
  resolveAuthorizationScopeWithAge,
  type ScopeResolverDeps,
} from "@rag/services";
import type { Logger } from "pino";

/**
 * Streamable HTTP transport per the MCP spec:
 *   - POST /mcp  — client → server JSON-RPC, optionally upgraded to SSE
 *   - GET  /mcp  — open standalone SSE stream for server → client notifications
 *   - DELETE /mcp — terminate the session
 *
 * Each MCP session gets its own McpServer instance because the SDK stores
 * per-connection request state on the server object. `buildServer` is called
 * lazily on the initialize request.
 */
/**
 * Normalize the `mcp-session-id` header. Node/Express types a header as
 * `string | string[] | undefined`; a repeated header arrives as `string[]`.
 * Casting it `as string | undefined` silently drops that case, so a duplicated
 * header would make every request look like a brand-new session. Collapse to
 * the first value instead.
 */
export function normalizeSessionId(
  raw: string | string[] | undefined,
): string | undefined {
  return Array.isArray(raw) ? raw[0] : raw;
}

/**
 * What a session is bound to, resolved from its initialize request's bearer
 * token: the retrieval scope, the consumer whose generation prompt `ask` uses
 * (`null` = native), and the principal its `audit_log` rows are attributed to.
 * All three come from the verified principal only.
 */
export interface McpSession {
  scope: AuthorizationScope;
  consumerId: string | null;
  /** `null` only on {@link DENY_ALL_SESSION}. */
  principal: Principal | null;
  /**
   * When the directory principals in `scope` were read (epoch ms,
   * `CallerDirectoryFacts.resolvedAt`); absent when it holds none. The
   * session ages from this, not from its initialize (isSessionScopeStale).
   */
  scopeResolvedAt?: number;
}

/** The fail-closed session for a credential that does not authenticate. */
export const DENY_ALL_SESSION: McpSession = {
  scope: DENY_ALL_SCOPE,
  consumerId: null,
  principal: null,
};

/**
 * A session's binding from its `Authorization` header. Only the verified
 * principal contributes: there is no header, body field or tool argument that
 * can name a consumer. The scope comes from `resolveAuthorizationScopeWithAge`, so a
 * caller with a directory identity carries its per-document ACL principals
 * (D-39); it rejects with `GroupResolutionError` when the directory cannot be
 * read, and the initialize request then fails with 503 (never a guessed set).
 */
export async function resolveMcpSession(
  authProvider: AuthProvider,
  authorization: string | undefined,
  deps: ScopeResolverDeps = {},
): Promise<McpSession> {
  const credential = authorization?.startsWith("Bearer ")
    ? authorization.slice(7).trim()
    : "";
  const principal = await authProvider.authenticate(credential);
  if (!principal) return DENY_ALL_SESSION;
  const { scope, resolvedAt } = await resolveAuthorizationScopeWithAge(
    principal,
    deps,
  );
  return {
    scope,
    consumerId: principal.consumerId ?? null,
    principal,
    ...(resolvedAt === null ? {} : { scopeResolvedAt: resolvedAt }),
  };
}

/**
 * Whether a session's bound scope must be re-resolved. A session keeps the
 * scope of its initialize request, so one holding directory principals
 * (groups read from Graph) is retired once the group cache window has passed
 * since the directory was READ (`resolvedAtMs`), the moment the resolver's
 * cache entry also expires, not since the session began: a session started on
 * a nearly expired cache entry would otherwise keep a revoked membership for up
 * to twice the window. Without a read time it is stale (fail closed).
 * A session bound from a user's own access grants (OIDC_USER_GRANTS) carries
 * the grant read time and ages out the same way, so a revoked grant stops
 * applying. A scope that read nothing (static source list, admin) is not
 * affected.
 */
export function isSessionScopeStale(
  scope: AuthorizationScope,
  resolvedAtMs: number | undefined,
  nowMs: number,
  maxAgeMs: number | undefined,
): boolean {
  if (maxAgeMs === undefined) return false;
  const directory =
    scope.aclPrincipals !== null && scope.aclPrincipals.length > 0;
  if (resolvedAtMs === undefined || !Number.isFinite(resolvedAtMs))
    return directory;
  return nowMs - resolvedAtMs >= maxAgeMs;
}

export interface HttpTransportOptions {
  /**
   * Build a session's McpServer. Called once per MCP session with the scope
   * and consumer resolved from THAT session's bearer token, so each session's
   * tools are confined to the token's allowed sources and its `ask` uses the
   * token's consumer prompt. See @rag/core access-control.
   */
  buildServer: (session: McpSession) => McpServer;
  port: number;
  logger: Logger;
  /**
   * Pluggable authenticator. REQUIRED — the MCP HTTP transport exposes search,
   * ask, list_sources, trigger_sync; running without auth lets anyone on the
   * network exfiltrate the entire indexed corpus. The same provider the HTTP
   * API uses (static tokens, OIDC JWTs, or both) so both surfaces authenticate
   * identically. `authenticate` returns a Principal or null (fail closed).
   */
  authProvider: AuthProvider;
  /**
   * Allowed Origin values for CORS. If a browser-based caller sends an
   * Origin header, it must match one of these. Mitigates DNS rebinding
   * attacks against localhost MCP servers. Empty array = reject all Origin
   * headers (non-browser callers don't send one — they pass through).
   */
  allowedOrigins?: readonly string[];
  /**
   * Caller-group resolver for per-document ACLs (`CoreDeps.groupResolver`);
   * undefined while ACL_ENFORCEMENT is off.
   */
  groupResolver?: GroupResolver;
  /**
   * Consumer knowledge bases and the OIDC user-grant lookup
   * (`CoreDeps.scopeResolver`).
   */
  scopeExtras?: Omit<ScopeResolverDeps, "groupResolver">;
  /**
   * Retire a session holding directory principals this long after its
   * directory read
   * (ACL_GROUP_CACHE_SECONDS); see `isSessionScopeStale`. The client then
   * gets 404 for the session id, which the MCP spec answers by
   * re-initializing.
   */
  scopeMaxAgeMs?: number;
}

export async function startHttp(opts: HttpTransportOptions): Promise<void> {
  const {
    buildServer,
    port,
    logger,
    authProvider,
    allowedOrigins = [],
    groupResolver,
    scopeExtras,
    scopeMaxAgeMs,
  } = opts;

  // Resolve a request's bearer credential to its session binding via the
  // shared AuthProvider (the same one the HTTP API uses): the principal's
  // scope and consumer, or DENY_ALL with no consumer when authentication
  // fails — fail CLOSED, never fall back to admin/all for an unrecognized
  // credential.
  const sessionForRequest = (req: Request): Promise<McpSession> =>
    resolveMcpSession(authProvider, req.headers.authorization, {
      ...scopeExtras,
      groupResolver,
    });

  const originSet = new Set(allowedOrigins);

  /**
   * Auth + Origin middleware. Applied only to /mcp routes; /health bypasses
   * so orchestrator probes don't need a token.
   */
  const guard = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    // DNS rebinding mitigation: if the caller is a browser (Origin header
    // present), require an exact match against the configured allow-list.
    const origin = req.headers.origin;
    if (typeof origin === "string" && origin.length > 0) {
      if (!originSet.has(origin)) {
        logger.warn({ origin }, "MCP request rejected: disallowed Origin");
        res.status(403).json({ error: "Forbidden: Origin not allowed" });
        return;
      }
    }

    const auth = req.headers.authorization;
    const credential = auth?.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!credential || !(await authProvider.authenticate(credential))) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    next();
  };

  const app = express();
  app.use(express.json({ limit: "4mb" }));
  // Auth gate. Order matters — must register BEFORE the /mcp routes. Express 4
  // does not await async middleware, so wrap it: a rejected promise becomes a
  // fail-closed 401 instead of an unhandled rejection.
  app.use("/mcp", (req: Request, res: Response, next: NextFunction) => {
    guard(req, res, next).catch((err) => {
      logger.error({ err }, "MCP auth guard error");
      if (!res.headersSent) res.status(401).json({ error: "Unauthorized" });
    });
  });

  // sessionId → live transport. The transport itself holds a reference to
  // the McpServer it was connected to, so we don't need to track servers
  // separately.
  //
  // Capacity-bounded: even an authenticated client can otherwise open many
  // sessions without DELETE'ing them, slowly growing this map. 1000 is a
  // generous ceiling for any realistic agent fleet; tune via MCP_MAX_SESSIONS.
  const MAX_SESSIONS = Math.max(
    1,
    Number(process.env.MCP_MAX_SESSIONS ?? 1000),
  );
  const transports = new Map<string, StreamableHTTPServerTransport>();
  // sessionId -> the scope it was bound with and when its directory
  // principals were read (isSessionScopeStale).
  const bindings = new Map<
    string,
    { scope: AuthorizationScope; resolvedAt: number | undefined }
  >();

  /**
   * The live transport for `sessionId`, or undefined when there is none or
   * its directory-derived scope has aged out. An aged-out session is closed,
   * so the client gets 404 and re-initializes with a freshly resolved scope.
   */
  const liveTransport = async (
    sessionId: string | undefined,
  ): Promise<StreamableHTTPServerTransport | "retired" | undefined> => {
    if (!sessionId) return undefined;
    const transport = transports.get(sessionId);
    const binding = bindings.get(sessionId);
    if (
      transport &&
      binding &&
      isSessionScopeStale(
        binding.scope,
        binding.resolvedAt,
        Date.now(),
        scopeMaxAgeMs,
      )
    ) {
      logger.info({ sessionId }, "MCP session retired: ACL scope aged out");
      transports.delete(sessionId);
      bindings.delete(sessionId);
      await transport.close().catch(() => undefined);
      return "retired";
    }
    return transport;
  };

  /** MCP spec: 404 for a session id tells the client to re-initialize. */
  const sendSessionNotFound = (res: Response): void => {
    res.status(404).json({
      jsonrpc: "2.0",
      error: { code: -32001, message: "Session not found" },
      id: null,
    });
  };

  app.post("/mcp", async (req: Request, res: Response) => {
    const sessionId = normalizeSessionId(req.headers["mcp-session-id"]);
    try {
      const live = await liveTransport(sessionId);
      if (live === "retired") {
        sendSessionNotFound(res);
        return;
      }
      let transport: StreamableHTTPServerTransport | undefined = live;

      if (!transport) {
        if (!isInitializeRequest(req.body)) {
          res.status(400).json({
            jsonrpc: "2.0",
            error: {
              code: -32000,
              message:
                "Bad Request: missing mcp-session-id header and request is not an initialize",
            },
            id: null,
          });
          return;
        }

        if (transports.size >= MAX_SESSIONS) {
          logger.warn(
            { count: transports.size, max: MAX_SESSIONS },
            "MCP session pool full — rejecting new initialize",
          );
          res.status(503).json({
            jsonrpc: "2.0",
            error: {
              code: -32000,
              message: "Server at session capacity; retry later",
            },
            id: null,
          });
          return;
        }

        // Resolve THIS session's scope and consumer from its initialize
        // request's token, and bind them to the per-session server so all of
        // the session's search/ask calls are confined to the token's sources
        // (and, D-39, its directory principals) and answered with the token's
        // consumer prompt. A directory failure rejects here, before any
        // session exists.
        const session = await sessionForRequest(req);

        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (sid) => {
            logger.info({ sessionId: sid }, "MCP session initialized");
            transports.set(sid, transport!);
            bindings.set(sid, {
              scope: session.scope,
              resolvedAt: session.scopeResolvedAt,
            });
          },
        });

        transport.onclose = () => {
          const sid = transport!.sessionId;
          if (sid) bindings.delete(sid);
          if (sid && transports.has(sid)) {
            logger.info({ sessionId: sid }, "MCP session closed");
            transports.delete(sid);
          }
        };

        const server = buildServer(session);
        await server.connect(transport);
      }

      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      if (err instanceof GroupResolutionError) {
        // Fail closed: no session is bound without the caller's real groups.
        // The Graph detail stays in the server log.
        logger.error(
          { err },
          "MCP initialize refused: group resolution failed",
        );
        if (!res.headersSent) {
          res.status(503).json({
            jsonrpc: "2.0",
            error: {
              code: -32000,
              message: "Service temporarily unavailable",
            },
            id: null,
          });
        }
        return;
      }
      logger.error({ err }, "Error handling MCP POST");
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null,
        });
      }
    }
  });

  const requireSession = async (
    req: Request,
    res: Response,
  ): Promise<StreamableHTTPServerTransport | null> => {
    const sessionId = normalizeSessionId(req.headers["mcp-session-id"]);
    if (!sessionId) {
      res.status(400).send("Missing mcp-session-id header");
      return null;
    }
    const transport = await liveTransport(sessionId);
    if (!transport || transport === "retired") {
      res.status(404).send("Unknown session");
      return null;
    }
    return transport;
  };

  app.get("/mcp", async (req: Request, res: Response) => {
    const transport = await requireSession(req, res);
    if (!transport) return;
    try {
      await transport.handleRequest(req, res);
    } catch (err) {
      logger.error({ err }, "Error handling MCP GET");
      if (!res.headersSent) res.status(500).end();
    }
  });

  app.delete("/mcp", async (req: Request, res: Response) => {
    const transport = await requireSession(req, res);
    if (!transport) return;
    try {
      await transport.handleRequest(req, res);
    } catch (err) {
      logger.error({ err }, "Error handling MCP DELETE");
      if (!res.headersSent) res.status(500).end();
    }
  });

  // Tiny healthcheck for orchestrators
  app.get("/health", (_req, res) => {
    res.json({ status: "ok" });
  });

  await new Promise<void>((resolve, reject) => {
    const server = app.listen(port, () => resolve());
    server.on("error", reject);
  });
}
