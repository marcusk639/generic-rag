import express from "express";
import type { NextFunction, Request, Response } from "express";
import { authorizeJWT } from "@microsoft/agents-hosting";
import type {
  AgentApplication,
  AuthConfiguration,
  Request as AgentRequest,
  TurnState,
} from "@microsoft/agents-hosting";

/**
 * The bot's HTTP surface:
 *   - `GET /health`: unauthenticated platform/compose healthcheck;
 *   - `POST /api/messages`: the Bot Framework channel endpoint. The SDK's
 *     `authorizeJWT` runs first and answers 401 to a missing, malformed or
 *     unverifiable bearer token (the bot always has a client id, so the SDK's
 *     anonymous development mode never applies); only then is the body parsed
 *     and the activity handed to the adapter.
 *
 * Built by hand rather than with `@microsoft/agents-hosting-express`'s
 * `startServer`, which creates its own adapter and logs with `console.log`.
 */
export function createServer(
  agent: Pick<AgentApplication<TurnState>, "adapter" | "run">,
  authConfig: AuthConfiguration,
): express.Express {
  const app = express();
  const jwt = authorizeJWT(authConfig);

  app.get("/health", (_req: Request, res: Response) => {
    res.status(200).json({ status: "ok" });
  });

  app.post(
    "/api/messages",
    (req: Request, res: Response, next: NextFunction) =>
      jwt(req as unknown as AgentRequest, res, next),
    // The adapter expects an already parsed body. The limit is Express's
    // default, made explicit.
    express.json({ limit: "100kb" }),
    async (req: Request, res: Response) => {
      await agent.adapter.process(req as unknown as AgentRequest, res, (ctx) =>
        agent.run(ctx),
      );
    },
  );

  return app;
}
