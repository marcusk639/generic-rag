import { describe, expect, it, vi } from "vitest";
import { MemoryStorageV2 } from "@microsoft/agents-hosting";
import { TeamsInfo } from "@microsoft/agents-hosting-extensions-teams";
import { KbAgent, createTeamsGetMemberOids } from "./bot.js";
import type { BotDeps } from "./bot.js";
import {
  botAuthorization,
  createProductionAuthDeps,
  resolveUserOid,
} from "./auth.js";
import { KbRateLimitedError, KbUnavailableError } from "./rag-client.js";
import {
  FakeTokenService,
  TEST_CONNECTION,
  TestAdapter,
  fakeJwt,
  invokeStatus,
  visible,
} from "./test-support.js";

const OAUTH_CARD = "application/vnd.microsoft.card.oauth";

/**
 * Deps whose `resolveUserOid` is the PRODUCTION resolver: it reads the user's
 * token through the SDK's user authorization (`auth.ts`), so the fake token
 * service in `test-support.ts` decides who is signed in.
 */
function makeDeps(over: Partial<BotDeps> = {}) {
  const authDeps = createProductionAuthDeps();
  return {
    resolveUserOid: vi.fn((ctx) => resolveUserOid(ctx, authDeps)),
    getMemberOids: vi.fn(async () => ["oid-A", "oid-B"]),
    resolveScope: vi.fn(async () => ({
      token: "scope-tok",
      allowedSourceIds: ["src-1"],
    })),
    askKb: vi.fn(async () => ({
      answer: "Per SOP",
      citations: [],
      disclaimer: "AI draft",
    })),
    submitFeedback: vi.fn(async () => undefined),
    storage: new MemoryStorageV2(),
    ...over,
  } satisfies BotDeps;
}

function harness(
  deps: BotDeps = makeDeps(),
  tokens: FakeTokenService = new FakeTokenService(),
) {
  const adapter = new TestAdapter(tokens);
  // One storage for sign-in state and history, as in production (index.ts).
  const agent = new KbAgent(deps, {
    storage: deps.storage,
    authorization: botAuthorization(TEST_CONNECTION),
    adapter,
  });
  const send = (partial: Record<string, unknown>) =>
    adapter.deliver(partial, (ctx) => agent.run(ctx));
  return { adapter, agent, send, tokens, deps };
}

const msg = (text: string, extra: Record<string, unknown> = {}) => ({
  type: "message",
  text,
  ...extra,
});
const dm = (text: string, from = "user-1") =>
  msg(text, {
    from: { id: from },
    conversation: { conversationType: "personal", id: "dm-hist" },
  });
const channel = (text: string, extra: Record<string, unknown> = {}) =>
  msg(text, {
    conversation: { conversationType: "channel", id: "c1" },
    ...extra,
  });
const signedOut = () => new FakeTokenService(null);

describe("KbAgent", () => {
  it("errors: shows the specific user-safe message a KbUserFacingError carries", async () => {
    const { send } = harness(
      makeDeps({
        askKb: vi.fn(async () => {
          throw new KbRateLimitedError();
        }),
      }),
    );
    const replies = visible(await send(dm("q?")));
    expect(replies[0]?.type).toBe("typing");
    expect(JSON.stringify(replies[1]?.attachments)).toMatch(/wait a minute/i);
  });

  it("history: a follow-up in the same conversation sends the previous exchange", async () => {
    const askKb = vi
      .fn()
      .mockResolvedValueOnce({
        answer: "Apply BK-CATCHUP [1].",
        citations: [],
        disclaimer: "d",
      })
      .mockResolvedValueOnce({
        answer: "Payroll uses PR-SETUP [1].",
        citations: [],
        disclaimer: "d",
      });
    const { send } = harness(makeDeps({ askKb }));

    await send(dm("How do I set up a new customer account?"));
    await send(dm("and for payroll?"));

    expect(askKb.mock.calls[0]?.[0].history ?? []).toEqual([]);
    expect(askKb.mock.calls[1]?.[0]).toMatchObject({
      question: "and for payroll?",
      history: [
        { role: "user", content: "How do I set up a new customer account?" },
        { role: "assistant", content: "Apply BK-CATCHUP [1]." },
      ],
    });
  });

  it("history: an exchange that finishes while another turn is in flight is not overwritten", async () => {
    let releaseFirst: () => void = () => {};
    const askKb = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseFirst = () =>
              resolve({
                answer: "first answer",
                citations: [],
                disclaimer: "d",
              });
          }),
      )
      .mockResolvedValueOnce({
        answer: "second answer",
        citations: [],
        disclaimer: "d",
      })
      .mockResolvedValue({ answer: "third", citations: [], disclaimer: "d" });
    const { send } = harness(makeDeps({ askKb }));

    const first = send(dm("first question"));
    await vi.waitFor(() => expect(askKb).toHaveBeenCalledTimes(1));
    await send(dm("second question"));
    releaseFirst();
    await first;
    await send(dm("third question"));

    const history = (
      askKb.mock.calls[2] as unknown as [
        { history: Array<{ content: string }> },
      ]
    )[0].history;
    expect(history.map((t) => t.content)).toEqual(
      expect.arrayContaining([
        "first question",
        "first answer",
        "second question",
        "second answer",
      ]),
    );
  });

  it("history: never shared between users in the same conversation", async () => {
    const askKb = vi.fn(async () => ({
      answer: "A",
      citations: [],
      disclaimer: "d",
    }));
    const { send } = harness(makeDeps({ askKb }));

    await send(dm("first", "user-1"));
    await send(dm("second", "user-2"));

    expect(
      (askKb.mock.calls[1] as unknown as [{ history?: unknown[] }])[0]
        .history ?? [],
    ).toEqual([]);
  });

  it("history: forwards at most the 12 most recent turns", async () => {
    const askKb = vi.fn(async () => ({
      answer: "A",
      citations: [],
      disclaimer: "d",
    }));
    const { send } = harness(makeDeps({ askKb }));

    for (let i = 0; i < 10; i++) await send(dm(`q${i}`));

    const last = (
      askKb.mock.calls[9] as unknown as [
        { history: Array<{ content: string }> },
      ]
    )[0];
    expect(last.history).toHaveLength(12);
    expect(last.history[11]?.content).toBe("A");
    expect(last.history[10]?.content).toBe("q8");
  });

  const ANSWER_ID = "11111111-1111-4111-8111-111111111111";
  const feedback = (value: unknown) => ({
    type: "message",
    value,
    conversation: { conversationType: "channel", id: "c1" },
  });

  it("feedback submit: records the vote under a token minted for the VERIFIED clicking user", async () => {
    const { send, deps } = harness();

    const replies = visible(
      await send(
        feedback({
          kind: "rag-feedback",
          answerId: ANSWER_ID,
          rating: "not_helpful",
        }),
      ),
    );
    expect(replies[0]?.text).toMatch(/thanks/i);

    expect(deps.resolveScope).toHaveBeenCalledWith({
      askerOid: "oid-A",
      conversationKind: "dm",
      memberOids: ["oid-A"],
    });
    expect(deps.submitFeedback).toHaveBeenCalledWith({
      answerId: ANSWER_ID,
      rating: "not_helpful",
      scopeToken: "scope-tok",
    });
    expect(deps.askKb).not.toHaveBeenCalled();
  });

  it("feedback submit: a malformed payload records nothing", async () => {
    const { send, deps } = harness();
    await send(
      feedback({
        kind: "rag-feedback",
        answerId: "not-a-uuid",
        rating: "great",
      }),
    );
    expect(deps.submitFeedback).not.toHaveBeenCalled();
    expect(deps.askKb).not.toHaveBeenCalled();
  });

  it("feedback submit: SSO not complete → asks the user to sign in and records nothing", async () => {
    const { send, deps } = harness(makeDeps(), signedOut());
    const replies = visible(
      await send(
        feedback({
          kind: "rag-feedback",
          answerId: ANSWER_ID,
          rating: "helpful",
        }),
      ),
    );
    expect(replies).toHaveLength(1);
    expect(JSON.stringify(replies[0])).toMatch(/sign in/i);
    expect(replies[0]?.attachments?.[0]?.contentType).not.toBe(OAUTH_CARD);
    expect(deps.submitFeedback).not.toHaveBeenCalled();
  });

  it("DM: sends a typing indicator, resolves personal scope, and replies with an answer card containing the disclaimer", async () => {
    const { send, deps } = harness();

    // Only an EXPLICIT "personal" conversation gets DM (personal-scope)
    // treatment — see the fail-safe inversion test below.
    const replies = visible(
      await send(
        msg("what is the intake SOP?", {
          conversation: { conversationType: "personal", id: "dm1" },
        }),
      ),
    );
    // Spec §4 / finding #7: a typing activity precedes the API call.
    expect(replies[0]?.type).toBe("typing");
    expect(JSON.stringify(replies[1]?.attachments)).toContain("AI draft");

    expect(deps.resolveScope).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationKind: "dm",
        askerOid: "oid-A",
        memberOids: ["oid-A"],
      }),
    );
    expect(deps.askKb).toHaveBeenCalledWith(
      expect.objectContaining({ scopeToken: "scope-tok" }),
    );
    // A DM's memberOids is derived from the asker alone — the channel
    // member-roster lookup is never needed (and never billed against Graph).
    expect(deps.getMemberOids).not.toHaveBeenCalled();
  });

  it("fail-closed: SSO not complete → an OAuthCard is sent and askKb is NEVER called", async () => {
    const { send, deps } = harness(makeDeps(), signedOut());

    const replies = visible(await send(dm("q?")));
    expect(replies).toHaveLength(1);
    expect(replies[0]?.attachments?.[0]?.contentType).toBe(OAUTH_CARD);
    // The SSO handler: the card names the Azure Bot OAuth connection and
    // carries the token-exchange resource Teams posts back silently.
    const card = replies[0]?.attachments?.[0]?.content as {
      connectionName?: string;
      tokenExchangeResource?: { id?: string };
    };
    expect(card.connectionName).toBe(TEST_CONNECTION);
    expect(card.tokenExchangeResource?.id).toBe("res-1");
    expect(deps.askKb).not.toHaveBeenCalled();
    expect(deps.resolveScope).not.toHaveBeenCalled();
  });

  it("fail-closed: a token without an oid claim never answers", async () => {
    const { send, deps } = harness(
      makeDeps(),
      new FakeTokenService(fakeJwt({ upn: "a@example.com" })),
    );
    const replies = visible(await send(dm("q?")));
    expect(JSON.stringify(replies)).toMatch(/sign in/i);
    expect(deps.resolveScope).not.toHaveBeenCalled();
    expect(deps.askKb).not.toHaveBeenCalled();
  });

  it("the stored original activity is resumed after signin/tokenExchange", async () => {
    const tokens = signedOut();
    const { send, deps } = harness(makeDeps(), tokens);

    // Turn 1: no token yet — the SDK stores the activity and sends the card.
    const first = visible(await send(dm("what is the intake SOP?")));
    expect(first[0]?.attachments?.[0]?.contentType).toBe(OAUTH_CARD);
    expect(deps.askKb).not.toHaveBeenCalled();

    // Turn 2: Teams posts the silent-SSO token-exchange invoke.
    const second = await send({
      type: "invoke",
      name: "signin/tokenExchange",
      value: {
        id: "exchange-1",
        connectionName: TEST_CONNECTION,
        token: "sso",
      },
      from: { id: "user-1" },
      conversation: { conversationType: "personal", id: "dm-hist" },
    });

    expect(invokeStatus(second)).toBe(200);
    expect(tokens.calls.map((c) => c.method)).toContain("exchangeTokenAsync");
    const replies = visible(second);
    expect(replies[0]?.type).toBe("typing");
    expect(JSON.stringify(replies[1]?.attachments)).toContain("AI draft");
    // The stored question — not something re-derived — is what gets asked,
    // under the identity the exchanged token carries.
    expect(deps.askKb).toHaveBeenCalledTimes(1);
    expect(deps.askKb).toHaveBeenCalledWith(
      expect.objectContaining({ question: "what is the intake SOP?" }),
    );
    expect(deps.resolveScope).toHaveBeenCalledWith(
      expect.objectContaining({ askerOid: "oid-A", conversationKind: "dm" }),
    );
  });

  it("signin/tokenExchange: a failed exchange never answers", async () => {
    const tokens = new FakeTokenService(null, null);
    const { send, deps } = harness(makeDeps(), tokens);
    await send(dm("q?"));

    const replies = await send({
      type: "invoke",
      name: "signin/tokenExchange",
      value: {
        id: "exchange-1",
        connectionName: TEST_CONNECTION,
        token: "bad",
      },
      from: { id: "user-1" },
      conversation: { conversationType: "personal", id: "dm-hist" },
    });
    // 412 asks Teams to retry the exchange; nothing is answered meanwhile.
    expect(invokeStatus(replies)).toBe(412);
    expect(deps.askKb).not.toHaveBeenCalled();
    expect(deps.resolveScope).not.toHaveBeenCalled();
  });

  it("signin/tokenExchange with no sign-in in progress is refused and never answers", async () => {
    const { send, deps } = harness();
    const replies = await send({
      type: "invoke",
      name: "signin/tokenExchange",
      value: { id: "exchange-1", connectionName: TEST_CONNECTION, token: "x" },
    });
    expect(invokeStatus(replies)).toBe(400);
    expect(deps.askKb).not.toHaveBeenCalled();
  });

  it("channel: fetches member oids and mints scope for the whole roster, not just the asker", async () => {
    const { send, deps } = harness();

    const replies = visible(await send(channel("q")));
    expect(replies[0]?.type).toBe("typing");
    expect(JSON.stringify(replies[1]?.attachments)).toContain("AI draft");

    expect(deps.getMemberOids).toHaveBeenCalledTimes(1);
    expect(deps.resolveScope).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationKind: "channel",
        memberOids: ["oid-A", "oid-B"],
      }),
    );
  });

  it("channel: the bot's own @mention is stripped from the question", async () => {
    const { send, deps } = harness();
    await send(
      channel("<at>Kb Bot</at> what is the intake SOP?", {
        entities: [
          {
            type: "mention",
            mentioned: { id: "bot-id", name: "Kb Bot" },
            text: "<at>Kb Bot</at>",
          },
        ],
      }),
    );
    expect(deps.askKb).toHaveBeenCalledWith(
      expect.objectContaining({ question: "what is the intake SOP?" }),
    );
  });

  it("fail-safe (#3): an UNKNOWN conversationType is treated as channel (intersection scope), never dm", async () => {
    const { send, deps } = harness();
    await send(
      msg("q", {
        conversation: { conversationType: "someFutureSurface", id: "c9" },
      }),
    );
    expect(deps.getMemberOids).toHaveBeenCalledTimes(1);
    expect(deps.resolveScope).toHaveBeenCalledWith(
      expect.objectContaining({ conversationKind: "channel" }),
    );
  });

  it("fail-closed (#2): an empty member roster yields the empty-scope card without minting any scope", async () => {
    const { send, deps } = harness(
      makeDeps({ getMemberOids: vi.fn(async () => []) }),
    );
    const replies = visible(await send(channel("q")));
    expect(replies[0]?.type).toBe("typing");
    expect(replies[1]?.attachments?.length ?? 0).toBeGreaterThan(0);
    expect(deps.resolveScope).not.toHaveBeenCalled();
    expect(deps.askKb).not.toHaveBeenCalled();
  });

  it("empty question (#6): a bare/whitespace message or bare @mention gets the usage card before any auth/scope/API work", async () => {
    const { send, deps, tokens } = harness();

    for (const activity of [
      msg("   "),
      // A message with NO text at all (attachment-only) must not crash.
      { type: "message" },
      channel("<at>Kb Bot</at>", {
        entities: [
          {
            type: "mention",
            mentioned: { id: "bot-id", name: "Kb Bot" },
            text: "<at>Kb Bot</at>",
          },
        ],
      }),
    ]) {
      const replies = visible(await send(activity));
      expect(JSON.stringify(replies[0]?.attachments)).toContain("Ask me");
    }

    // Not even the token service is asked: an empty question costs nothing.
    expect(tokens.calls).toEqual([]);
    expect(deps.resolveUserOid).not.toHaveBeenCalled();
    expect(deps.resolveScope).not.toHaveBeenCalled();
    expect(deps.askKb).not.toHaveBeenCalled();
  });

  it("empty scope: replies with the empty-scope card and never calls askKb", async () => {
    const { send, deps } = harness(
      makeDeps({
        resolveScope: vi.fn(async () => ({
          token: "scope-tok",
          allowedSourceIds: [],
        })),
      }),
    );
    const replies = visible(await send(dm("what is the intake SOP?")));
    expect(replies[0]?.type).toBe("typing");
    expect(replies[1]?.attachments?.length ?? 0).toBeGreaterThan(0);
    expect(deps.askKb).not.toHaveBeenCalled();
  });

  it("KbUnavailableError from askKb yields an error card, not a crash", async () => {
    const { send } = harness(
      makeDeps({
        askKb: vi.fn(async () => {
          throw new KbUnavailableError();
        }),
      }),
    );
    const replies = visible(await send(dm("q?")));
    expect(replies[0]?.type).toBe("typing");
    expect(replies[1]?.attachments?.length ?? 0).toBeGreaterThan(0);
  });

  it("an unexpected error is swallowed into a generic error card, never leaked", async () => {
    const { send } = harness(
      makeDeps({
        askKb: vi.fn(async () => {
          throw new Error("db connection reset by peer at 10.0.0.5:5432");
        }),
      }),
    );
    const replies = visible(await send(dm("q?")));
    expect(replies[0]?.type).toBe("typing");
    const rendered = JSON.stringify(replies[1]?.attachments);
    expect(rendered.length).toBeGreaterThan(0);
    expect(rendered).not.toContain("10.0.0.5");
    expect(rendered).not.toContain("db connection reset");
  });

  it("an error escaping the turn (token service down) sends only the generic card", async () => {
    const tokens = new FakeTokenService();
    tokens.failLookups = true;
    const { send, deps } = harness(makeDeps(), tokens);
    const replies = visible(await send(dm("q?")));
    expect(replies).toHaveLength(1);
    const rendered = JSON.stringify(replies[0]);
    expect(rendered).toContain("Something went wrong.");
    expect(rendered).not.toContain("token service unavailable");
    expect(deps.askKb).not.toHaveBeenCalled();
  });

  it("refuses to start without the SSO authorization handler", () => {
    expect(
      () =>
        new KbAgent(makeDeps(), {
          storage: new MemoryStorageV2(),
          authorization: {},
          adapter: new TestAdapter(),
        }),
    ).toThrow(/sso/);
  });
});

describe("createTeamsGetMemberOids", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- minimal context; only recipient.id is consulted
  const ctx = { activity: { recipient: { id: "bot-id" } } } as any;

  it("accumulates ALL pages before returning (never a partial roster)", async () => {
    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce({
        continuationToken: "next",
        members: [{ id: "m1", aadObjectId: "oid-1" }],
      })
      .mockResolvedValueOnce({
        continuationToken: "",
        members: [{ id: "m2", aadObjectId: "oid-2" }],
      });

    const oids = await createTeamsGetMemberOids(fetchPage)(ctx);
    expect(oids).toEqual(["oid-1", "oid-2"]);
    expect(fetchPage).toHaveBeenCalledTimes(2);
    expect(fetchPage).toHaveBeenNthCalledWith(2, ctx, "next");
  });

  it("fail-closed (#2): ANY member without an aadObjectId collapses the result to [] (on any page)", async () => {
    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce({
        continuationToken: "next",
        members: [{ id: "m1", aadObjectId: "oid-1" }],
      })
      .mockResolvedValueOnce({
        continuationToken: "",
        members: [{ id: "guest-1", aadObjectId: undefined }],
      });

    expect(await createTeamsGetMemberOids(fetchPage)(ctx)).toEqual([]);
  });

  it("excludes the bot itself from the roster without failing closed", async () => {
    const fetchPage = vi.fn().mockResolvedValueOnce({
      continuationToken: "",
      members: [
        { id: "bot-id", aadObjectId: undefined },
        { id: "m1", aadObjectId: "oid-1" },
      ],
    });

    expect(await createTeamsGetMemberOids(fetchPage)(ctx)).toEqual(["oid-1"]);
  });

  it("TeamsInfo.getPagedMembers is called with (context, pageSize, continuationToken)", async () => {
    const spy = vi
      .spyOn(TeamsInfo, "getPagedMembers")
      .mockResolvedValueOnce({
        continuationToken: "page-2",
        members: [{ id: "m1", aadObjectId: "oid-1" }],
      } as never)
      .mockResolvedValueOnce({
        continuationToken: "",
        members: [{ id: "m2", aadObjectId: "oid-2" }],
      } as never);
    try {
      expect(await createTeamsGetMemberOids()(ctx)).toEqual(["oid-1", "oid-2"]);
      expect(spy).toHaveBeenNthCalledWith(1, ctx, undefined, undefined);
      expect(spy).toHaveBeenNthCalledWith(2, ctx, undefined, "page-2");
    } finally {
      spy.mockRestore();
    }
  });
});
