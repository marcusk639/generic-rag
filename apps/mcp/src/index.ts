// Public surface of @rag/mcp for test harnesses. The `main.ts` entrypoint stays
// the production binary; this barrel exposes the building blocks without
// starting a server.
export { buildServer } from "./server.js";
export { resolveMcpSession, type McpSession } from "./transports/http.js";
