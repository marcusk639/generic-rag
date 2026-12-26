/**
 * Test harness for the Agents SDK port (D-42). The SDK ships no test adapter,
 * so this drives the REAL `AgentApplication` pipeline — user authorization,
 * the stored sign-in activity, routing — through a `CloudAdapter` subclass
 * that records outgoing activities instead of calling the Bot Connector, and
 * a fake Bot Framework token service in the turn's `UserTokenClientKey` slot
 * (the slot the SDK's `AzureBotAuthorization` reads). Test-only: never
 * imported by production code.
 */
import { Activity, ActivityTypes } from "@microsoft/agents-activity";
import type { ConversationReference } from "@microsoft/agents-activity";
import {
  CloudAdapter,
  TurnContext,
  type ResourceResponse,
} from "@microsoft/agents-hosting";

type Identity = Parameters<CloudAdapter["continueConversation"]>[0];

export const TEST_APP_ID = "00000000-0000-0000-0000-0000000000a1";
export const TEST_TENANT_ID = "00000000-0000-0000-0000-0000000000b2";
export const TEST_CONNECTION = "conn";

/** An unsigned JWT carrying `claims` — enough for the bot's claim decode. */
export function fakeJwt(claims: Record<string, unknown>): string {
  const part = (v: unknown) =>
    Buffer.from(JSON.stringify(v)).toString("base64url");
  return `${part({ alg: "none", typ: "JWT" })}.${part(claims)}.sig`;
}

export interface TokenServiceCall {
  method: string;
  userId: string;
  connectionName: string;
}

/**
 * Fake Bot Framework token service. `userToken` is what the service holds for
 * the user (null = not signed in yet); `exchangeResult` is what a
 * `signin/tokenExchange` redeems to (null = the exchange fails).
 */
export class FakeTokenService {
  readonly calls: TokenServiceCall[] = [];
  /** Throw from every lookup (a token-service outage). */
  failLookups = false;

  constructor(
    public userToken: string | null = fakeJwt({ oid: "oid-A" }),
    public exchangeResult: string | null = fakeJwt({ oid: "oid-A" }),
  ) {}

  async getTokenOrSignInResource(userId: string, connectionName: string) {
    this.calls.push({
      method: "getTokenOrSignInResource",
      userId,
      connectionName,
    });
    if (this.failLookups) throw new Error("token service unavailable");
    if (this.userToken) {
      return {
        tokenResponse: { token: this.userToken },
        signInResource: undefined,
      };
    }
    return {
      tokenResponse: undefined,
      signInResource: {
        signInLink: "https://token.example.invalid/signin",
        tokenExchangeResource: { id: "res-1", uri: "api://botid-x/scope" },
        tokenPostResource: { sasUrl: "https://token.example.invalid/post" },
      },
    };
  }

  async exchangeTokenAsync(
    userId: string,
    connectionName: string,
    _channelId: string,
    _request: { token?: string },
  ) {
    this.calls.push({ method: "exchangeTokenAsync", userId, connectionName });
    if (!this.exchangeResult) return { token: undefined };
    this.userToken = this.exchangeResult;
    return { token: this.exchangeResult };
  }

  async signOut(userId: string, connectionName: string) {
    this.calls.push({ method: "signOut", userId, connectionName });
    this.userToken = null;
  }
}

const DEFAULT_ACTIVITY = {
  type: ActivityTypes.Message,
  channelId: "msteams",
  serviceUrl: "https://smba.example.invalid/teams/",
  from: { id: "user-1", aadObjectId: "oid-A" },
  recipient: { id: "bot-id", name: "Kb Bot" },
  conversation: { id: "conv-1", conversationType: "personal" },
};

/**
 * `CloudAdapter` that records every outgoing activity (including invoke
 * responses) and runs long-running continuations (the SDK resumes the stored
 * activity after `signin/tokenExchange` through `continueConversation`) in
 * process, so a test can await them with `drain()`.
 */
export class TestAdapter extends CloudAdapter {
  readonly sent: Activity[] = [];
  private readonly background: Promise<void>[] = [];

  constructor(readonly tokens: FakeTokenService = new FakeTokenService()) {
    super({ clientId: TEST_APP_ID, tenantId: TEST_TENANT_ID });
  }

  override async sendActivities(
    _context: TurnContext,
    activities: Activity[],
  ): Promise<ResourceResponse[]> {
    this.sent.push(...activities);
    return activities.map((_, i) => ({ id: `sent-${this.sent.length + i}` }));
  }

  override async continueConversation(
    identity: Identity,
    reference: ConversationReference,
    logic: (context: TurnContext) => Promise<void>,
  ): Promise<void> {
    const run = (async () => {
      const context = new TurnContext(
        this,
        Activity.getContinuationActivity(reference),
        typeof identity === "string" ? undefined : identity,
      );
      context.turnState.set(this.UserTokenClientKey, this.tokens);
      await this.runMiddleware(context, logic);
    })();
    this.background.push(run);
    return run;
  }

  /** Delivers one inbound activity through `logic` (usually `agent.run`) and
   * returns everything sent in reply, continuations included. */
  async deliver(
    partial: Record<string, unknown>,
    logic: (context: TurnContext) => Promise<void>,
  ): Promise<Activity[]> {
    const before = this.sent.length;
    const activity = Activity.fromObject({
      ...DEFAULT_ACTIVITY,
      id: `in-${Math.random().toString(36).slice(2)}`,
      ...partial,
    });
    const context = new TurnContext(this, activity, { aud: TEST_APP_ID });
    context.turnState.set(this.UserTokenClientKey, this.tokens);
    await this.runMiddleware(context, logic);
    await this.drain();
    return this.sent.slice(before);
  }

  async drain(): Promise<void> {
    while (this.background.length > 0) {
      await this.background.shift();
    }
  }
}

/** Replies a user would see (invoke responses and traces filtered out). */
export function visible(activities: Activity[]): Activity[] {
  return activities.filter(
    (a) =>
      a.type !== ActivityTypes.InvokeResponse && a.type !== ActivityTypes.Trace,
  );
}

/** The status of the invoke response a turn produced, if any. */
export function invokeStatus(activities: Activity[]): number | undefined {
  const response = activities.find(
    (a) => a.type === ActivityTypes.InvokeResponse,
  );
  return (response?.value as { status?: number } | undefined)?.status;
}
