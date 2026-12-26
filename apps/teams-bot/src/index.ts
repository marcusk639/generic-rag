import { loadBotConfig } from "./config.js";
import { KbAgent, createProductionBotDeps } from "./bot.js";
import { botAuthorization } from "./auth.js";
import { KbCloudAdapter, botAuthConfig } from "./adapter.js";
import { createServer } from "./server.js";
import { createLogger } from "./logger.js";
import { createBotStorage } from "./state.js";

/**
 * Entry point for the Teams KB bot (Microsoft 365 Agents SDK, D-42). Reads
 * config from env, builds the `KbAgent` on a `KbCloudAdapter`, and serves
 * `POST /api/messages` (JWT-authorized) and `GET /health` (`server.ts`).
 */

const config = loadBotConfig(process.env);
const logger = createLogger();
const authConfig = botAuthConfig(config);
if (config.govAcceptance) {
  logger.warn(
    { azureCloud: config.azureCloud, m365Cloud: config.m365Cloud },
    "Government Teams bot started under BOT_GOV_ACCEPTANCE: unverified in GCC High until the runbook acceptance check passes",
  );
}

// Sign-in state, conversation history and token-exchange claims, in one
// versioned store every replica shares (Blob on Azure; in-process for local
// dev when BOT_STATE_CONTAINER_URL is unset). See state.ts.
const storage = createBotStorage(config.state, logger);

const agent = new KbAgent(createProductionBotDeps(config, storage, logger), {
  storage,
  authorization: botAuthorization(config.botOauthConnectionName),
  adapter: new KbCloudAdapter(authConfig, config.botFramework),
});

createServer(agent, authConfig).listen(config.port, () => {
  logger.info(
    {
      port: config.port,
      authType: config.connection.authType,
      state: config.state ? "blob" : "memory",
    },
    `Teams bot listening on port ${config.port}`,
  );
});
