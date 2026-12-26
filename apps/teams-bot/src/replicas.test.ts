/**
 * More than one replica (Task E2): two `KbAgent` instances, each on its own
 * adapter, share one versioned storage (production: `BlobsStorageV2`; here
 * the SDK's `MemoryStorageV2`, the same StorageV2 contract) and one Bot
 * Framework token service, the way two Container Apps replicas would.
 */
import { describe, expect, it, vi } from "vitest";
import { MemoryStorageV2 } from "@microsoft/agents-hosting";
import type { StorageV2 } from "@microsoft/agents-hosting";
import { KbAgent } from "./bot.js";
import type { BotDeps } from "./bot.js";
import {
  botAuthorization,
  createProductionAuthDeps,
  resolveUserOid,
} from "./auth.js";
import {
  FakeTokenService,
  TEST_CONNECTION,
  TestAdapter,
  invokeStatus,
  visible,
} from "./test-support.js";

const ANSWER_CARD_TEXT = "AI draft";

function makeDeps(storage: StorageV2, over: Partial<BotDeps> = {}): BotDeps {
  const authDeps = createProductionAuthDeps();
  return {
    resolveUserOid: (ctx) => resolveUserOid(ctx, authDeps),
    getMemberOids: vi.fn(async () => ["oid-A"]),
    resolveScope: vi.fn(async () => ({
      token: "scope-tok",
      allowedSourceIds: ["src-1"],
    })),
    askKb: vi.fn(async () => ({
      answer: "Per SOP",
      citations: [],
      disclaimer: ANSWER_CARD_TEXT,
    })),
    submitFeedback: vi.fn(async () => undefined),
    storage,
    ...over,
  };
}

/** One replica: its own adapter and agent over the shared storage. */
function replica(deps: BotDeps, tokens: FakeTokenService) {
  const adapter = new TestAdapter(tokens);
  const agent = new KbAgent(deps, {
    storage: deps.storage,
    authorization: botAuthorization(TEST_CONNECTION),
    adapter,
  });
  return (partial: Record<string, unknown>) =>
    adapter.deliver(partial, (ctx) => agent.run(ctx));
}

const conversation = { conversationType: "personal", id: "dm-shared" };
const dm = (text: string) => ({
  type: "message",
  text,
  from: { id: "user-1" },
  conversation,
});
const exchange = (id = "exchange-1") => ({
  type: "invoke",
  name: "signin/tokenExchange",
  value: { id, connectionName: TEST_CONNECTION, token: "sso" },
  from: { id: "user-1" },
  conversation,
});

const answers = (replies: Awaited<ReturnType<ReturnType<typeof replica>>>) =>
  visible(replies).filter((a) =>
    JSON.stringify(a.attachments ?? []).includes(ANSWER_CARD_TEXT),
  );

describe("two replicas sharing one storage", () => {
  it("two agents sharing one storage keep both turns when they write history concurrently", async () => {
    const storage = new MemoryStorageV2();
    // Both model calls are held until both replicas are waiting on one, so
    // both history writes start from the same (empty) stored history.
    let release: () => void = () => {};
    const bothAsked = new Promise<void>((resolve) => (release = resolve));
    let asked = 0;
    const askKb = vi.fn(async (input: { question: string }) => {
      asked += 1;
      if (asked === 2) release();
      if (asked <= 2) await bothAsked;
      return {
        answer: `answer to ${input.question}`,
        citations: [],
        disclaimer: ANSWER_CARD_TEXT,
      };
    });
    const tokens = new FakeTokenService();
    const a = replica(makeDeps(storage, { askKb }), tokens);
    const b = replica(makeDeps(storage, { askKb }), tokens);

    await Promise.all([a(dm("first question")), b(dm("second question"))]);
    await a(dm("third question"));

    const third = askKb.mock.calls[2]?.[0] as unknown as {
      history: Array<{ content: string }>;
    };
    expect(third.history.map((t) => t.content).sort()).toEqual(
      [
        "first question",
        "answer to first question",
        "second question",
        "answer to second question",
      ].sort(),
    );
  });

  it("a duplicate signin/tokenExchange invoke delivered to a second instance answers once", async () => {
    const storage = new MemoryStorageV2();
    const tokens = new FakeTokenService(null);
    const deps = makeDeps(storage);
    const a = replica(deps, tokens);
    const b = replica(deps, tokens);

    // The question arrives on replica A, which sends the OAuthCard and stores
    // the activity in the shared storage.
    await a(dm("what is the intake SOP?"));
    expect(deps.askKb).not.toHaveBeenCalled();

    // Teams delivers the same exchange twice, and each copy lands on a
    // different replica at the same time.
    const [onA, onB] = await Promise.all([a(exchange()), b(exchange())]);

    expect(invokeStatus(onA)).toBe(200);
    expect(invokeStatus(onB)).toBe(200);
    expect(answers(onA).length + answers(onB).length).toBe(1);
    expect(deps.askKb).toHaveBeenCalledTimes(1);
  });

  it("a duplicate exchange that arrives after the first finished is acknowledged, not refused or answered", async () => {
    const storage = new MemoryStorageV2();
    const tokens = new FakeTokenService(null);
    const deps = makeDeps(storage);
    const a = replica(deps, tokens);
    const b = replica(deps, tokens);

    await a(dm("what is the intake SOP?"));
    const first = await a(exchange());
    const duplicate = await b(exchange());

    expect(answers(first)).toHaveLength(1);
    expect(invokeStatus(duplicate)).toBe(200);
    // The same body the SDK sends for a handled exchange.
    expect(duplicate.find((a) => a.type === "invokeResponse")?.value).toEqual({
      status: 200,
      body: { id: "exchange-1", connectionName: TEST_CONNECTION },
    });
    expect(visible(duplicate)).toHaveLength(0);
    expect(deps.askKb).toHaveBeenCalledTimes(1);
  });

  it("a failed exchange does not mark its id, so Teams' retry of it still signs the user in", async () => {
    const storage = new MemoryStorageV2();
    const tokens = new FakeTokenService(null, null);
    const deps = makeDeps(storage);
    const a = replica(deps, tokens);
    const b = replica(deps, tokens);

    await a(dm("what is the intake SOP?"));
    expect(invokeStatus(await a(exchange()))).toBe(412);

    // The token service recovers before Teams retries the same exchange id.
    tokens.exchangeResult = new FakeTokenService().exchangeResult;
    const retry = await b(exchange());

    expect(invokeStatus(retry)).toBe(200);
    expect(answers(retry)).toHaveLength(1);
    expect(deps.askKb).toHaveBeenCalledTimes(1);
  });

  it("the sign-in started on one replica completes on the other", async () => {
    const storage = new MemoryStorageV2();
    const tokens = new FakeTokenService(null);
    const deps = makeDeps(storage);
    const a = replica(deps, tokens);
    const b = replica(deps, tokens);

    await a(dm("what is the intake SOP?"));
    const onB = await b(exchange());

    expect(invokeStatus(onB)).toBe(200);
    expect(answers(onB)).toHaveLength(1);
    expect(deps.askKb).toHaveBeenCalledWith(
      expect.objectContaining({ question: "what is the intake SOP?" }),
    );
  });
});
