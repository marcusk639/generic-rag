import { describe, expect, it, vi } from "vitest";
import {
  MemoryStorageV2,
  StorageOperationStatus,
} from "@microsoft/agents-hosting";
import type {
  StorageReadResults,
  StorageWriteOptions,
  StorageWriteResults,
} from "@microsoft/agents-hosting";
import {
  ConversationHistory,
  clampTurn,
  HISTORY_STORED_TURNS,
  HISTORY_WRITE_RETRIES,
} from "./history.js";
import { MAX_HISTORY_TURN_CHARS } from "@rag/core";
import type { Logger } from "./logger.js";

const KEY = "teams-bot/history/msteams/conv/user";
const turn = (content: string) => ({ role: "user" as const, content });

function logger() {
  return { warn: vi.fn(), error: vi.fn() } as unknown as Logger & {
    warn: ReturnType<typeof vi.fn>;
    error: ReturnType<typeof vi.fn>;
  };
}

/**
 * MemoryStorageV2 whose next `interleave` writes are each preceded by a
 * write from "another replica", so the version this writer read is stale.
 */
class RacingStorage extends MemoryStorageV2 {
  readonly writeOptions: Array<StorageWriteOptions | undefined> = [];
  constructor(private interleave: number) {
    super();
  }
  override async write<T extends object>(
    changes: Record<string, T>,
    options?: StorageWriteOptions,
  ): Promise<StorageWriteResults> {
    this.writeOptions.push(options);
    if (this.interleave > 0) {
      this.interleave -= 1;
      const current = (await super.read<{ turns: unknown[] }>([KEY]))[KEY];
      const turns = current?.value?.turns ?? [];
      await super.write({
        [KEY]: { turns: [...turns, turn(`other-${this.interleave}`)] },
      });
    }
    return super.write(changes, options);
  }
}

describe("ConversationHistory", () => {
  it("creates the history create-only when none exists", async () => {
    const storage = new RacingStorage(0);
    const history = new ConversationHistory(storage, logger());
    await history.append(KEY, [turn("q1")]);
    expect(storage.writeOptions[0]).toEqual({ mode: "createOnly" });
    expect(await history.read(KEY)).toEqual([turn("q1")]);
  });

  it("writes with the version it read as the expected version", async () => {
    const storage = new RacingStorage(0);
    const history = new ConversationHistory(storage, logger());
    await history.append(KEY, [turn("q1")]);
    const version = (await storage.read([KEY]))[KEY]?.version;
    await history.append(KEY, [turn("q2")]);
    expect(storage.writeOptions[1]).toEqual({ expectedVersion: version });
  });

  it("re-reads and retries on a conflict, keeping the other writer's turn", async () => {
    const storage = new RacingStorage(2);
    const history = new ConversationHistory(storage, logger());
    await history.append(KEY, [turn("mine")]);
    const contents = (await history.read(KEY)).map((t) => t.content);
    expect(contents).toEqual(["other-1", "other-0", "mine"]);
  });

  it(`gives up after ${HISTORY_WRITE_RETRIES} retries, logs, and never throws`, async () => {
    const storage = new RacingStorage(HISTORY_WRITE_RETRIES + 1);
    const log = logger();
    const history = new ConversationHistory(storage, log);
    await expect(history.append(KEY, [turn("mine")])).resolves.toBeUndefined();
    expect(storage.writeOptions).toHaveLength(HISTORY_WRITE_RETRIES + 1);
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect((await history.read(KEY)).map((t) => t.content)).not.toContain(
      "mine",
    );
  });

  it("succeeds on the last allowed retry", async () => {
    const storage = new RacingStorage(HISTORY_WRITE_RETRIES);
    const history = new ConversationHistory(storage, logger());
    await history.append(KEY, [turn("mine")]);
    expect((await history.read(KEY)).at(-1)?.content).toBe("mine");
  });

  it(`keeps at most ${HISTORY_STORED_TURNS} turns`, async () => {
    const history = new ConversationHistory(new MemoryStorageV2(), logger());
    for (let i = 0; i < HISTORY_STORED_TURNS + 5; i += 1) {
      await history.append(KEY, [turn(`q${i}`)]);
    }
    const turns = await history.read(KEY);
    expect(turns).toHaveLength(HISTORY_STORED_TURNS);
    expect(turns.at(-1)?.content).toBe(`q${HISTORY_STORED_TURNS + 4}`);
  });

  it("treats a malformed stored value as no history", async () => {
    const storage = new MemoryStorageV2();
    await storage.write({ [KEY]: { turns: [{ role: "system", content: 1 }] } });
    const history = new ConversationHistory(storage, logger());
    expect(await history.read(KEY)).toEqual([]);
    await history.append(KEY, [turn("q")]);
    expect(await history.read(KEY)).toEqual([turn("q")]);
  });

  it("a storage failure costs only the history: read is empty, append is logged", async () => {
    const failing = new MemoryStorageV2();
    const boom = async (): Promise<StorageReadResults> => {
      throw new Error("blob unreachable");
    };
    failing.read = boom as MemoryStorageV2["read"];
    const log = logger();
    const history = new ConversationHistory(failing, log);
    expect(await history.read(KEY)).toEqual([]);
    await expect(history.append(KEY, [turn("q")])).resolves.toBeUndefined();
    expect(log.error).toHaveBeenCalledTimes(2);
  });

  it("an unexpected write status is logged, not retried", async () => {
    const storage = new MemoryStorageV2();
    const write = vi.fn(async () => ({
      [KEY]: { key: KEY, status: StorageOperationStatus.NotFound },
    }));
    storage.write = write as unknown as MemoryStorageV2["write"];
    const log = logger();
    await new ConversationHistory(storage, log).append(KEY, [turn("q")]);
    expect(write).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalledTimes(1);
  });
});

describe("over-long turns", () => {
  const long = "x".repeat(MAX_HISTORY_TURN_CHARS * 2);

  it("stores a turn no longer than the API accepts", async () => {
    const history = new ConversationHistory(new MemoryStorageV2(), logger());
    await history.append(KEY, [turn(long)]);
    const [stored] = await history.read(KEY);
    expect(stored?.content.length).toBe(MAX_HISTORY_TURN_CHARS);
  });

  it("does not split a surrogate pair at the cut", () => {
    const content =
      "a".repeat(MAX_HISTORY_TURN_CHARS - 2) + "\u{1F600}" + "tail";
    const clamped = clampTurn(turn(content)).content;
    expect(clamped.length).toBeLessThanOrEqual(MAX_HISTORY_TURN_CHARS);
    expect(clamped).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });

  it("clamps an over-long turn already in state when reading", async () => {
    const storage = new MemoryStorageV2();
    await storage.write({ [KEY]: { turns: [turn(long), turn("short")] } });
    const turns = await new ConversationHistory(storage, logger()).read(KEY);
    expect(turns[0]?.content.length).toBe(MAX_HISTORY_TURN_CHARS);
    expect(turns[1]?.content).toBe("short");
  });
});
