import pino from "pino";
import { EgressPolicy, loadConfig } from "@rag/core";
import { bootCore, initMonitoring } from "@rag/runtime";
import { buildServer } from "./server.js";

/**
 * Entry point for the HTTP API. Reads config from env, boots the shared graph
 * (`bootCore`: refuses to start on a dimension mismatch or missing indexes), starts
 * Fastify, and wires graceful shutdown so in-flight requests + DB connections
 * + pg-boss listeners all drain cleanly on SIGTERM/SIGINT.
 */
async function main(): Promise<void> {
  const config = loadConfig();
  initMonitoring(config.monitoring, EgressPolicy.fromEnv());
  const logger = pino({
    level: process.env.LOG_LEVEL ?? "info",
    base: { service: "rag-api" },
  });

  const deps = await bootCore(config, logger);

  const app = await buildServer({ config, logger, deps });

  await app.listen({ host: config.api.host, port: config.api.port });
  logger.info(
    { host: config.api.host, port: config.api.port },
    "API server listening",
  );

  const shutdown = async (signal: string): Promise<void> => {
    logger.info({ signal }, "shutting down");
    let exitCode = 0;
    try {
      await app.close();
    } catch (err) {
      logger.error({ err }, "error during shutdown");
      exitCode = 1;
    }
    // Drain pg-boss and the pool even if Fastify failed to close;
    // `close()` logs and swallows its own failures.
    await deps.close();
    process.exit(exitCode);
  };

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((err: unknown) => {
  // Use stderr directly here — pino isn't constructed yet if loadConfig fails.
  process.stderr.write(
    `Fatal startup error: ${(err as Error).stack ?? String(err)}\n`,
  );
  process.exit(1);
});
