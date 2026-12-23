import { Activity, ActivityTypes } from "@microsoft/agents-activity";
import {
  AgentApplication,
  MessageFactory,
  RouteRank,
  TurnState,
} from "@microsoft/agents-hosting";
import type {
  AuthorizationOptions,
  CloudAdapter,
  Storage,
  TurnContext,
} from "@microsoft/agents-hosting";
import { TeamsInfo } from "@microsoft/agents-hosting-extensions-teams";
import type { TeamsChannelAccount } from "@microsoft/agents-hosting-extensions-teams";
import {
  SSO_HANDLER_ID,
  SsoRequiredError,
  createProductionAuthDeps,
  resolveUserOid,
} from "./auth.js";
import { KbUserFacingError, askKb, submitFeedback } from "./rag-client.js";
import type { AskAnswer, FeedbackRating, HistoryTurn } from "./rag-client.js";
import {
  FEEDBACK_SUBMIT_KIND,
  answerCard,
  emptyScopeCard,
  errorCard,
  usageCard,
} from "./cards.js";
import { createProductionScopeDeps, mintScope } from "./scope.js";
import type { BotConfig } from "./config.js";
import { createLogger } from "./logger.js";
import type { Logger } from "./logger.js";

/** Which flavor of Teams conversation the asker is in. Drives both the
 * member-roster lookup and which scope the answer is restricted to. */
export type ConversationKind = "dm" | "channel";

/** Input to `BotDeps.resolveScope` — mirrors `MintScopeTokenInput`
 * (`scope.ts`) so the production wiring is a thin pass-through. */
export interface ResolveScopeInput {
  askerOid: string;
  conversationKind: ConversationKind;
  memberOids: string[];
}

/**
 * The signed scope token PLUS the source-ids it grants — exactly what
 * `scope.ts`'s `mintScope` returns. The handler needs `allowedSourceIds`
 * (not just the opaque token) so it can decide "empty scope" purely to
 * avoid an API call, before any token leaves the process. Production
 * wiring (`createProductionBotDeps` below) delegates straight to
 * `mintScope` — there is no separate resolution logic here.
 */
export interface ResolvedScope {
  token: string;
  allowedSourceIds: string[];
}

/**
 * Collaborators the turn orchestration needs, all injected so the agent is
 * testable through the real Agents SDK pipeline (`test-support.ts`: no live
 * Teams, no network, no DB). `createProductionBotDeps` below wires the real
 * implementations for `apps/teams-bot/src/index.ts`. Sign-in itself (the
 * OAuthCard and the `signin/tokenExchange` invoke) belongs to the SDK's user
 * authorization (`auth.ts:botAuthorization`), not to these deps.
 */
export interface BotDeps {
  /** Resolves the verified Entra `oid` of the user driving this turn
   * (production: the SDK SSO handler's token → decode `oid`).
   * Fail-closed: throws `SsoRequiredError` (from `auth.ts`) when there is no
   * token or no `oid` — the handler must then stop, never fall through to an
   * answer. */
  resolveUserOid(context: TurnContext): Promise<string>;
  /** Member `oid`s of the current channel/groupChat. Only called for
   * `conversationKind === "channel"` — a DM's scope is just the asker.
   * Fail-closed contract: MUST return `[]` (never a partial roster) when
   * any member's `oid` can't be established — see
   * `createTeamsGetMemberOids`. */
  getMemberOids(context: TurnContext): Promise<string[]>;
  /** Mints the scope token AND surfaces the source-ids it grants, so the
   * handler can short-circuit an empty scope without calling the API. */
  resolveScope(input: ResolveScopeInput): Promise<ResolvedScope>;
  /** Asks the RAG API the user's question under the minted scope. Throws
   * a `KbUserFacingError` (from `rag-client.ts`) on any failure. */
  askKb(input: {
    question: string;
    scopeToken: string;
    history?: HistoryTurn[];
  }): Promise<AskAnswer>;
  /** Records a feedback vote under the clicking user's own scope token.
   * Throws `KbUnavailableError` on failure. */
  submitFeedback(input: {
    answerId: string;
    rating: FeedbackRating;
    scopeToken: string;
  }): Promise<void>;
  /** Holds per-user conversation history. Production: the same storage the
   * agent keeps its sign-in state in (`index.ts`). */
  storage: Storage;
  /** Structured logger for failures (N-6: routes teams-bot errors into the
   * same pino stream as the API instead of `console.*`). Optional so test
   * doubles don't need to supply one — the constructor falls back to a
   * default logger. Production wiring always supplies the real one. */
  logger?: Logger;
}

const SIGN_IN_FALLBACK_MESSAGE =
  "Please sign in to Microsoft Teams to use the knowledge base bot.";
const FEEDBACK_THANKS_MESSAGE = "Thanks for the feedback.";
const FEEDBACK_SIGN_IN_MESSAGE =
  "Please sign in (send me any question) before leaving feedback.";
const FEEDBACK_FAILED_MESSAGE =
  "Sorry — your feedback couldn't be recorded. Please try again later.";
const GENERIC_ERROR_MESSAGE =
  "Something went wrong answering your question. Please try again in a moment.";
const TURN_ERROR_MESSAGE = "Something went wrong.";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface FeedbackVote {
  answerId: string;
  rating: FeedbackRating;
}

/** Strictly validate an `Action.Submit` payload as a feedback vote. Anything
 * else (including a malformed vote) returns null and records nothing. */
function parseFeedbackSubmit(value: unknown): FeedbackVote | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  if (v.kind !== FEEDBACK_SUBMIT_KIND) return null;
  if (typeof v.answerId !== "string" || !UUID_RE.test(v.answerId)) return null;
  if (v.rating !== "helpful" && v.rating !== "not_helpful") return null;
  return { answerId: v.answerId, rating: v.rating };
}

/**
 * The question a message asks: its text with the bot's own @mention removed
 * (Teams prefixes channel/groupChat messages with "<at>Kb Bot</at>"). Works
 * on a shallow copy, because route selection runs before the turn and again
 * on a resumed activity, and must see the same text both times. No text, or
 * a bare mention, is "" — the usage card, before any auth.
 */
function questionOf(activity: Activity): string {
  if (typeof activity.text !== "string" || activity.text.trim().length === 0) {
    return "";
  }
  const copy = Object.assign(
    Object.create(Object.getPrototypeOf(activity) as object) as Activity,
    activity,
  );
  return copy.removeRecipientMention().trim();
}

const isMessage = (context: TurnContext): boolean =>
  context.activity.type === ActivityTypes.Message;

/**
 * Conversation history for follow-up questions (decision B0: ephemeral).
 * Kept in `BotDeps.storage`; losing it degrades the bot to single-turn
 * answers, never to wrong ones.
 *
 * Keyed per (channel, conversation, user) — one user's conversation is never
 * fed into another user's retrieval, even in a shared channel.
 *
 * `HISTORY_STORED_TURNS` bounds storage growth; `HISTORY_FORWARDED_TURNS` is
 * the API's request bound (@rag/core MAX_HISTORY_TURNS). How many turns the
 * rewrite actually uses is decided server-side by the condenser.
 */
const HISTORY_STORED_TURNS = 20;
const HISTORY_FORWARDED_TURNS = 12;

function historyKey(context: TurnContext): string | null {
  const channelId = context.activity.channelId;
  const conversationId = context.activity.conversation?.id;
  const userId = context.activity.from?.id;
  if (!channelId || !conversationId || !userId) return null;
  return `teams-bot/history/${channelId}/${conversationId}/${userId}`;
}

/**
 * Classifies the conversation. Fail-safe inversion: ONLY an explicit
 * `"personal"` conversationType gets the asker's full personal scope (DM);
 * `"channel"`, `"groupChat"`, and anything unknown/missing gets the
 * member-intersection channel scope. An unrecognized surface must default
 * to the NARROWER scope, never the broader personal one — a new/renamed
 * Teams conversationType silently mapping to personal scope would leak the
 * asker's private grants to everyone who can read the conversation.
 */
function classifyConversation(context: TurnContext): ConversationKind {
  return context.activity.conversation?.conversationType === "personal"
    ? "dm"
    : "channel";
}

export interface KbAgentOptions {
  /** Where the SDK keeps sign-in state (the activity awaiting sign-in). */
  storage: Storage;
  /** Must contain the `SSO_HANDLER_ID` handler (`auth.ts:botAuthorization`). */
  authorization: AuthorizationOptions;
  /** Production: `KbCloudAdapter` (`adapter.ts`); tests: `TestAdapter`. */
  adapter: CloudAdapter;
}

function agentOptions(opts: KbAgentOptions) {
  const hasSso = Object.keys(opts.authorization).some(
    (id) => id.toLowerCase() === SSO_HANDLER_ID,
  );
  if (!hasSso) {
    throw new Error(
      `KbAgent needs the "${SSO_HANDLER_ID}" user authorization handler`,
    );
  }
  return {
    storage: opts.storage,
    authorization: opts.authorization,
    adapter: opts.adapter,
    // questionOf strips the mention itself, the same way at route selection
    // and in the handler; the SDK's in-place strip would run between them.
    removeRecipientMention: false,
    startTypingTimer: false,
  };
}

/**
 * The Teams KB agent (Microsoft 365 Agents SDK, D-42). Three message routes,
 * mutually exclusive so their order does not matter:
 *   - a feedback vote (`Action.Submit`), identity from the clicker's token;
 *   - no question (blank text, attachment only, bare @mention) → usage card,
 *     before any auth/scope/API work;
 *   - a question, behind the SDK's SSO handler: without a token the SDK sends
 *     the OAuthCard and stores this activity; after `signin/tokenExchange` it
 *     resumes the stored activity here.
 * The answer flow routes DM vs channel conversations differently (a channel
 * answer is restricted to what every member shares access to; see
 * `scope.ts`'s compliance-critical doc comment on `mintScope`).
 */
export class KbAgent extends AgentApplication<TurnState> {
  private readonly deps: BotDeps;
  private readonly logger: Logger;

  constructor(deps: BotDeps, opts: KbAgentOptions) {
    super(agentOptions(opts));
    this.deps = deps;
    this.logger = deps.logger ?? createLogger();

    this.addRoute(
      async (ctx) =>
        isMessage(ctx) && parseFeedbackSubmit(ctx.activity.value) !== null,
      async (ctx) => {
        const vote = parseFeedbackSubmit(ctx.activity.value);
        if (vote) await this.recordFeedback(ctx, vote);
      },
    );
    this.addRoute(
      async (ctx) =>
        isMessage(ctx) &&
        parseFeedbackSubmit(ctx.activity.value) === null &&
        questionOf(ctx.activity) === "",
      async (ctx) => {
        await ctx.sendActivity(MessageFactory.attachment(usageCard()));
      },
    );
    this.addRoute(
      async (ctx) =>
        isMessage(ctx) &&
        parseFeedbackSubmit(ctx.activity.value) === null &&
        questionOf(ctx.activity) !== "",
      async (ctx) => this.handleQuestion(ctx),
      false,
      RouteRank.Unspecified,
      [SSO_HANDLER_ID],
    );

    // Anything that escapes a handler (or the SDK's own sign-in step): log
    // full detail server-side, show only a fixed card.
    this.onError(async (context, error) => {
      this.logger.error({ err: error }, "Teams bot: unhandled turn error");
      try {
        await context.sendActivity(
          MessageFactory.attachment(errorCard(TURN_ERROR_MESSAGE)),
        );
      } catch (sendError) {
        this.logger.error(
          { err: sendError },
          "Teams bot: failed to send error card",
        );
      }
    });

    // A failed sign-in (cancelled consent, connection mismatch): a fixed
    // card, never an answer.
    this.onSignInFailure(async (context) => {
      await context.sendActivity(
        MessageFactory.attachment(errorCard(SIGN_IN_FALLBACK_MESSAGE)),
      );
    });
  }

  private async handleQuestion(context: TurnContext): Promise<void> {
    const question = questionOf(context.activity);
    const conversationKind = classifyConversation(context);
    let askerOid: string;
    try {
      askerOid = await this.deps.resolveUserOid(context);
    } catch (error) {
      if (error instanceof SsoRequiredError) {
        // The SDK let the turn through but no verified oid came with it
        // (e.g. a token without the claim): stop, never answer.
        this.logger.warn("KbAgent: signed-in turn carried no verified oid");
        await context.sendActivity(
          MessageFactory.attachment(errorCard(SIGN_IN_FALLBACK_MESSAGE)),
        );
        return;
      }
      await this.sendErrorCard(context, error);
      return;
    }
    await this.answer(context, askerOid, question, conversationKind);
  }

  /**
   * The answer flow (typing → member roster → scope → ask → card). The caller
   * must already hold a VERIFIED `askerOid` — this method never establishes
   * identity itself.
   */
  private async answer(
    context: TurnContext,
    askerOid: string,
    question: string,
    conversationKind: ConversationKind,
  ): Promise<void> {
    try {
      // Spec §4: show responsiveness during LLM latency.
      await context.sendActivity(new Activity(ActivityTypes.Typing));

      const memberOids =
        conversationKind === "channel"
          ? await this.deps.getMemberOids(context)
          : [askerOid];

      // Fail-closed (#2): an empty roster means membership could not be
      // fully established (e.g. a member without a resolvable oid). Never
      // mint a scope from a partial member set — the intersection over a
      // SHRUNKEN set is BROADER, which is the leak direction.
      if (memberOids.length === 0) {
        await context.sendActivity(
          MessageFactory.attachment(emptyScopeCard(conversationKind)),
        );
        return;
      }

      const { token, allowedSourceIds } = await this.deps.resolveScope({
        askerOid,
        conversationKind,
        memberOids,
      });

      if (allowedSourceIds.length === 0) {
        await context.sendActivity(
          MessageFactory.attachment(emptyScopeCard(conversationKind)),
        );
        return;
      }

      const history = await this.readHistory(context);
      const answer = await this.deps.askKb({
        question,
        scopeToken: token,
        history: history.slice(-HISTORY_FORWARDED_TURNS),
      });

      await context.sendActivity(MessageFactory.attachment(answerCard(answer)));
      await this.appendHistory(context, question, answer.answer);
    } catch (error) {
      await this.sendErrorCard(context, error);
    }
  }

  private async readHistory(context: TurnContext): Promise<HistoryTurn[]> {
    const key = historyKey(context);
    if (!key) return [];
    try {
      const stored = (await this.deps.storage.read([key]))[key] as
        { turns?: HistoryTurn[] } | undefined;
      return Array.isArray(stored?.turns) ? stored.turns : [];
    } catch (error) {
      this.logger.error(
        { err: error },
        "KbAgent: failed to read conversation history",
      );
      return [];
    }
  }

  private async appendHistory(
    context: TurnContext,
    question: string,
    answer: string,
  ): Promise<void> {
    const key = historyKey(context);
    if (!key) return;
    // Re-read rather than reuse the history read before the (slow) model call:
    // a second message from the same user can finish in the meantime, and
    // writing the stale copy back would drop its exchange.
    const history = await this.readHistory(context);
    const exchange: HistoryTurn[] = [
      { role: "user", content: question },
      { role: "assistant", content: answer },
    ];
    const turns = [...history, ...exchange].slice(-HISTORY_STORED_TURNS);
    try {
      await this.deps.storage.write({ [key]: { turns } });
    } catch (error) {
      // Losing history only costs the next follow-up its context.
      this.logger.error(
        { err: error },
        "KbAgent: failed to store conversation history",
      );
    }
  }

  /**
   * Record a feedback vote. Identity comes from the clicking user's verified
   * SSO `oid` — never from the card payload — and the vote is sent under a
   * token minted for that user alone, so it is attributed to whoever clicked,
   * not whoever asked. Failures only cost the vote; they never surface detail.
   */
  private async recordFeedback(
    context: TurnContext,
    vote: FeedbackVote,
  ): Promise<void> {
    try {
      const oid = await this.deps.resolveUserOid(context);
      const { token } = await this.deps.resolveScope({
        askerOid: oid,
        conversationKind: "dm",
        memberOids: [oid],
      });
      await this.deps.submitFeedback({ ...vote, scopeToken: token });
      await context.sendActivity(FEEDBACK_THANKS_MESSAGE);
    } catch (error) {
      if (error instanceof SsoRequiredError) {
        await context.sendActivity(FEEDBACK_SIGN_IN_MESSAGE);
        return;
      }
      this.logger.error({ err: error }, "KbAgent: failed to record feedback");
      await context.sendActivity(FEEDBACK_FAILED_MESSAGE);
    }
  }

  private async sendErrorCard(
    context: TurnContext,
    error: unknown,
  ): Promise<void> {
    if (error instanceof KbUserFacingError) {
      await context.sendActivity(
        MessageFactory.attachment(errorCard(error.message)),
      );
      return;
    }

    // Any other error (DB failure, unexpected exception, etc.): log full
    // detail server-side only via the structured logger. The user-facing
    // card is always the generic message — never the raw error, which
    // could leak internal details (connection strings, stack traces, etc.).
    this.logger.error(
      { err: error },
      "KbAgent: unexpected error handling message",
    );
    await context.sendActivity(
      MessageFactory.attachment(errorCard(GENERIC_ERROR_MESSAGE)),
    );
  }
}

/** One page of conversation members, as returned by
 * `TeamsInfo.getPagedMembers` (`TeamsPagedMembersResult`,
 * agents-hosting-extensions-teams `client/teamsConnectorClient.types.ts`:
 * `{ continuationToken, members }`). */
export interface MemberPage {
  continuationToken?: string;
  members: Pick<TeamsChannelAccount, "id" | "aadObjectId">[];
}

/** Fetches one page of the current conversation's roster. Injectable so the
 * pagination + fail-closed logic below is unit-testable without TeamsInfo's
 * static, connector-backed call. */
export type FetchMemberPage = (
  context: TurnContext,
  continuationToken?: string,
) => Promise<MemberPage>;

const defaultFetchMemberPage: FetchMemberPage = (context, continuationToken) =>
  // Paged roster API — signature confirmed against the installed
  // @microsoft/agents-hosting-extensions-teams@1.10.2 (src/teamsInfo.ts:196):
  //   getPagedMembers(context, pageSize?, continuationToken?)
  //     → Promise<TeamsPagedMembersResult>
  TeamsInfo.getPagedMembers(context, undefined, continuationToken);

/**
 * Production `getMemberOids`: the FULL member roster of the current
 * channel/groupChat, accumulated across every page of
 * `TeamsInfo.getPagedMembers` before any scope is computed — answering from
 * a partial page would shrink the member set and therefore BROADEN the
 * intersection scope (the leak direction).
 *
 * Fail-closed (#2): if ANY member (other than the bot itself) lacks a
 * usable `aadObjectId`, this returns `[]` — the empty-scope card fires.
 * Dropping such a member instead would remove their grants from the
 * intersection constraint, leaking content they can't access into a
 * conversation they can read.
 */
export function createTeamsGetMemberOids(
  fetchPage: FetchMemberPage = defaultFetchMemberPage,
): (context: TurnContext) => Promise<string[]> {
  return async (context: TurnContext): Promise<string[]> => {
    const botId = context.activity.recipient?.id;
    const oids: string[] = [];
    let continuationToken: string | undefined;

    do {
      const page = await fetchPage(context, continuationToken);
      for (const member of page.members) {
        // Spec §3: the bot itself is excluded from the member set.
        if (botId && member.id === botId) {
          continue;
        }
        if (!member.aadObjectId) {
          return [];
        }
        oids.push(member.aadObjectId);
      }
      continuationToken = page.continuationToken || undefined;
    } while (continuationToken);

    return oids;
  };
}

/**
 * Builds the production `BotDeps`, wired to the SDK SSO handler (`auth.ts`),
 * the real DB-backed scope resolvers + signer (`scope.ts`), the real RAG API
 * client (`rag-client.ts`), and the real paged Teams member-roster lookup
 * above.
 *
 * `resolveScope` delegates directly to `scope.ts`'s `mintScope` — the
 * dm/channel resolver-selection branch lives ONLY there. This file must
 * never re-implement that branch: a copy here that isn't kept in sync with
 * `scope.ts` is exactly how a channel answer could leak the asker's
 * personal grants.
 */
export function createProductionBotDeps(
  config: BotConfig,
  storage: Storage,
  logger: Logger,
): BotDeps {
  const authDeps = createProductionAuthDeps(SSO_HANDLER_ID);
  const scopeDeps = createProductionScopeDeps(config);

  return {
    resolveUserOid: (context) => resolveUserOid(context, authDeps),
    getMemberOids: createTeamsGetMemberOids(),
    resolveScope: (input) => mintScope(input, scopeDeps),
    askKb: (input) => askKb(input, { ragApiUrl: config.ragApiUrl, fetch }),
    submitFeedback: (input) =>
      submitFeedback(input, { ragApiUrl: config.ragApiUrl, fetch }),
    storage,
    logger,
  };
}
