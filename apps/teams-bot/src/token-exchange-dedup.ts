import { Activity, ActivityTypes } from "@microsoft/agents-activity";
import {
  StorageOperationStatus,
  StorageWriteMode,
} from "@microsoft/agents-hosting";
import type {
  Middleware,
  StorageV2,
  TurnContext,
} from "@microsoft/agents-hosting";
import type { Logger } from "./logger.js";

/**
 * How long a redeemed exchange id is remembered. Teams sends its duplicates
 * within seconds; an hour is ample and bounds what the store keeps live.
 */
export const EXCHANGE_ID_TTL_SECONDS = 3600;

const TOKEN_EXCHANGE = "signin/tokenExchange";

function exchangeKey(context: TurnContext): string | null {
  const { activity } = context;
  if (activity.type !== ActivityTypes.Invoke) return null;
  if (activity.name !== TOKEN_EXCHANGE) return null;
  const id = (activity.value as { id?: unknown } | undefined)?.id;
  const channelId = activity.channelId;
  const conversationId = activity.conversation?.id;
  if (typeof id !== "string" || id.length === 0 || id.length > 256) {
    return null;
  }
  if (!channelId || !conversationId) return null;
  return `teams-bot/token-exchange/${channelId}/${conversationId}/${id}`;
}

/**
 * Lets exactly one replica process each `signin/tokenExchange` invoke.
 *
 * Teams can deliver the same exchange more than once (one per signed-in
 * client), and with more than one replica the copies can land on different
 * instances at the same moment. The 1.10.2 SDK has no guard: each copy reads
 * the stored sign-in, redeems the token and resumes the stored question, so
 * the user would get the answer twice (botbuilder had
 * TeamsSSOTokenExchangeMiddleware; the Agents SDK ships no equivalent).
 *
 * The first copy claims the exchange id with a create-only write to the
 * storage every replica shares; a copy that loses the claim answers the
 * invoke 200 and stops. A claim whose turn did not answer 200 (the exchange
 * failed and the SDK asked Teams to retry with 412) is released, so the retry
 * of that same id is processed. Storage errors propagate: an unclaimed copy
 * is never processed.
 */
export class TokenExchangeDedup implements Middleware {
  constructor(
    private readonly storage: StorageV2,
    private readonly logger: Logger,
  ) {}

  async onTurn(context: TurnContext, next: () => Promise<void>): Promise<void> {
    const key = exchangeKey(context);
    if (!key) {
      await next();
      return;
    }

    const exchangeValue = context.activity.value as {
      id?: string;
      connectionName?: string;
    };
    const claim = (
      await this.storage.write(
        { [key]: { claimedAt: Date.now() } },
        { mode: StorageWriteMode.CreateOnly, ttl: EXCHANGE_ID_TTL_SECONDS },
      )
    )[key];
    if (claim?.status === StorageOperationStatus.Conflict) {
      this.logger.info(
        "Teams bot: duplicate signin/tokenExchange acknowledged",
      );
      await context.sendActivity(
        Activity.fromObject({
          type: ActivityTypes.InvokeResponse,
          // Same shape as the SDK's own 200 for a handled exchange.
          value: {
            status: 200,
            body: {
              id: exchangeValue.id,
              connectionName: exchangeValue.connectionName,
            },
          },
        }),
      );
      return;
    }
    if (claim?.status !== StorageOperationStatus.Succeeded) {
      throw new Error(`token exchange claim failed: ${claim?.status}`);
    }

    let status: number | undefined;
    context.onSendActivities(async (_ctx, activities, send) => {
      for (const a of activities) {
        if (a.type === ActivityTypes.InvokeResponse) {
          status = (a.value as { status?: number } | undefined)?.status;
        }
      }
      return send();
    });

    let succeeded = false;
    try {
      await next();
      succeeded = status === 200;
    } finally {
      if (!succeeded) await this.release(key, claim.version);
    }
  }

  private async release(key: string, version?: string): Promise<void> {
    try {
      await this.storage.delete(
        [key],
        version ? { expectedVersion: version } : undefined,
      );
    } catch (error) {
      // The id stays claimed until its TTL: Teams' retry of it is then
      // acknowledged without signing in, and the user gets the magic code.
      this.logger.error(
        { err: error },
        "Teams bot: failed to release a token exchange claim",
      );
    }
  }
}
