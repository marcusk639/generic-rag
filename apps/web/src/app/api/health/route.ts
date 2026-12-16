import { pgSslOption } from "@rag/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Unauthenticated liveness check for platform/compose healthchecks.
 * Deliberately excluded from the auth middleware's protected-route check
 * (see src/middleware.ts) — a healthcheck must succeed before a user has
 * ever signed in.
 *
 * It also validates DATABASE_SSL (no DB access): the BFF's pool is created
 * lazily, so an invalid value would otherwise pass the healthcheck and then
 * fail every signed-in request. Failing here rejects the deploy instead. The
 * response names the key only, never the configured value.
 */
export async function GET(): Promise<Response> {
  try {
    pgSslOption(process.env.DATABASE_SSL);
  } catch (err) {
    // This app has no logging library; the full message goes to server logs.
    console.warn(
      `[health] ${err instanceof Error ? err.message : String(err)}`,
    );
    return Response.json(
      { status: "error", reason: "invalid DATABASE_SSL" },
      { status: 503 },
    );
  }
  return Response.json({ status: "ok" });
}
