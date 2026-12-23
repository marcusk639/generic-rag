import { MemoryStorage } from "@microsoft/agents-hosting";
import { loadBotConfig } from "./config.js";
import { KbAgent, createProductionBotDeps } from "./bot.js";
import { botAuthorization } from "./auth.js";
import { KbCloudAdapter, botAuthConfig } from "./adapter.js";
import { createServer } from "./server.js";
import { createLogger } from "./logger.js";

/**
 * Entry point for the Teams KB bot (Microsoft 365 Agents SDK, D-42). Reads
 * config from env, builds the `KbAgent` on a `KbCloudAdapter`, and serves
 * `POST /api/messages` (JWT-authorized) and `GET /health` (`server.ts`).
 */

const config = loadBotConfig(process.env);
const logger = createLogger();
const authConfig = botAuthConfig(config);

// Sign-in state (the activity awaiting sign-in) and conversation history.
// MemoryStorage is per replica, so the bot runs as ONE replica until E2 moves
// this to Blob storage.
const storage = new MemoryStorage();

const agent = new KbAgent(createProductionBotDeps(config, storage, logger), {
  storage,
  authorization: botAuthorization(config.botOauthConnectionName),
  adapter: new KbCloudAdapter(authConfig, config.botFramework),
});

createServer(agent, authConfig).listen(config.port, () => {
  logger.info(
    { port: config.port, authType: config.connection.authType },
    `Teams bot listening on port ${config.port}`,
  );
});
