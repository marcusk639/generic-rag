import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { Logger } from "pino";
import {
  hashEntryVariants,
  keyIdOf,
  parseDictionaryKey,
  type TermEntry,
} from "@rag/term-screen";
import type { ProtectedTermSnapshot } from "@rag/db";
import {
  createProtectedTermHasher,
  createProtectedTermsScreen,
  type ProtectedTermStore,
} from "./protected-terms-screen.js";

const KEY_HEX = createHash("sha256").update("pt-screen-key").digest("hex");
const KEY = parseDictionaryKey(KEY_HEX);
const OTHER = parseDictionaryKey(
  createHash("sha256").update("pt-screen-other").digest("hex"),
);
/** Synthetic sentinel term: must never appear in a log line or an error. */
const SENTINEL = "Quorvandel Brightspire";
const ENTRIES: TermEntry[] = [{ entity: SENTINEL }];

function logger() {
  const lines: unknown[] = [];
  const rec = (...args: unknown[]) => lines.push(args);
  return {
    lines,
    log: {
      info: vi.fn(rec),
      warn: vi.fn(rec),
      error: vi.fn(rec),
    } as unknown as Logger,
  };
}

function snapshot(
  version: string,
  entries: TermEntry[] = ENTRIES,
  key: Buffer = KEY,
): ProtectedTermSnapshot {
  if (entries.length === 0) return { version, lists: [] };
  const { variants, dropped } = hashEntryVariants(entries, key);
  return {
    version,
    lists: [
      {
        id: "list-1",
        keyId: keyIdOf(key),
        entries: entries.length,
        dropped,
        variants,
      },
    ],
  };
}

/** A mutable in-memory store: `current` is what the database holds now. */
interface FakeStore {
  current: ProtectedTermSnapshot;
  versionCalls: number;
  loadCalls: number;
  failVersion: boolean;
  failLoad: boolean;
  store: ProtectedTermStore;
}

function store(initial: ProtectedTermSnapshot): FakeStore {
  const s: FakeStore = {
    current: initial,
    versionCalls: 0,
    loadCalls: 0,
    failVersion: false,
    failLoad: false,
    store: {
      version: async () => {
        s.versionCalls++;
        if (s.failVersion) throw new Error(`db down near ${SENTINEL}`);
        return s.current.version;
      },
      load: async () => {
        s.loadCalls++;
        if (s.failLoad) throw new Error(`load failed near ${SENTINEL}`);
        return s.current;
      },
    },
  };
  return s;
}

const TEXT = `Meeting notes about ${SENTINEL} and the plan.`;
const cats = (hits: { category: string }[]) => hits.map((h) => h.category);

describe("protected-terms screen", () => {
  it("screens a stored term, an identifier, and reports names enabled", async () => {
    const s = store(snapshot("3"));
    const { log } = logger();
    const screen = await createProtectedTermsScreen({
      store: s.store,
      key: KEY,
      logger: log,
    });
    expect(screen.namesEnabled).toBe(true);
    expect(cats(await screen.screen(TEXT))).toEqual(["protected-term"]);
    expect(cats(await screen.screen("SSN 078-05-1120"))).toEqual(["ssn"]);
    expect(await screen.screen("nothing to see")).toEqual([]);
  });

  it("picks up a change on the next screen (version check per call)", async () => {
    const s = store(snapshot("1", []));
    const { log } = logger();
    const screen = await createProtectedTermsScreen({
      store: s.store,
      key: KEY,
      logger: log,
    });
    expect(screen.namesEnabled).toBe(false);
    expect(await screen.screen(TEXT)).toEqual([]);

    s.current = snapshot("2");
    expect(cats(await screen.screen(TEXT))).toEqual(["protected-term"]);
    expect(screen.namesEnabled).toBe(true);

    // Retiring the only list stops screening the term at once.
    s.current = snapshot("3", []);
    expect(await screen.screen(TEXT)).toEqual([]);
    expect(screen.namesEnabled).toBe(false);
  });

  it("does not reload while the version is unchanged", async () => {
    const s = store(snapshot("5"));
    const { log } = logger();
    const screen = await createProtectedTermsScreen({
      store: s.store,
      key: KEY,
      logger: log,
    });
    const loads = s.loadCalls;
    await screen.screen(TEXT);
    await screen.screenMany!([TEXT, TEXT, TEXT]);
    expect(s.loadCalls).toBe(loads);
    // One version check per call, not per text.
    expect(s.versionCalls).toBe(2);
  });

  it("shares one reload between concurrent screens", async () => {
    const s = store(snapshot("1"));
    const { log } = logger();
    const screen = await createProtectedTermsScreen({
      store: s.store,
      key: KEY,
      logger: log,
    });
    const loads = s.loadCalls;
    s.current = snapshot("2");
    const results = await Promise.all([1, 2, 3].map(() => screen.screen(TEXT)));
    for (const r of results) expect(cats(r)).toEqual(["protected-term"]);
    expect(s.loadCalls).toBe(loads + 1);
  });

  describe("fails closed", () => {
    it("a failed version check is screen-failed, never the old dictionary", async () => {
      const s = store(snapshot("1"));
      const { log, lines } = logger();
      const screen = await createProtectedTermsScreen({
        store: s.store,
        key: KEY,
        logger: log,
      });
      s.failVersion = true;
      expect(cats(await screen.screen("clean text"))).toEqual([
        "screen-failed",
      ]);
      expect((await screen.screenMany!(["a", "b"])).map(cats)).toEqual([
        ["screen-failed"],
        ["screen-failed"],
      ]);
      expect(JSON.stringify(lines)).not.toContain(SENTINEL);
    });

    it("a failed reload is screen-failed, and the next call retries", async () => {
      const s = store(snapshot("1", []));
      const { log, lines } = logger();
      const screen = await createProtectedTermsScreen({
        store: s.store,
        key: KEY,
        logger: log,
      });
      s.current = snapshot("2");
      s.failLoad = true;
      // The catalogue changed and could not be read: an empty (old)
      // dictionary would pass TEXT, so the screen must not use it.
      expect(cats(await screen.screen(TEXT))).toEqual(["screen-failed"]);
      expect(cats(await screen.screen(TEXT))).toEqual(["screen-failed"]);
      s.failLoad = false;
      expect(cats(await screen.screen(TEXT))).toEqual(["protected-term"]);
      expect(JSON.stringify(lines)).not.toContain(SENTINEL);
    });

    it("a load that returns an older version than the one seen is screen-failed", async () => {
      const s = store(snapshot("4"));
      const { log } = logger();
      const screen = await createProtectedTermsScreen({
        store: s.store,
        key: KEY,
        logger: log,
      });
      let stale = true;
      s.store.version = async () => "6";
      s.store.load = async () => (stale ? snapshot("5") : snapshot("6"));
      expect(cats(await screen.screen(TEXT))).toEqual(["screen-failed"]);
      stale = false;
      expect(cats(await screen.screen(TEXT))).toEqual(["protected-term"]);
    });

    it("a catalogue version that goes DOWN (an in-place restore) is reloaded, never ignored", async () => {
      const s = store(snapshot("10", []));
      const { log } = logger();
      const screen = await createProtectedTermsScreen({
        store: s.store,
        key: KEY,
        logger: log,
      });
      expect(await screen.screen(TEXT)).toEqual([]);
      s.current = snapshot("9");
      expect(cats(await screen.screen(TEXT))).toEqual(["protected-term"]);
      expect(screen.namesEnabled).toBe(true);
    });

    it("a reload that does not return the version just read is screen-failed", async () => {
      const s = store(snapshot("10", []));
      const { log } = logger();
      const screen = await createProtectedTermsScreen({
        store: s.store,
        key: KEY,
        logger: log,
      });
      s.store.version = async () => "9";
      s.store.load = async () => snapshot("8");
      expect(cats(await screen.screen(TEXT))).toEqual(["screen-failed"]);
    });

    it("a list hashed with a different key appearing at runtime is screen-failed", async () => {
      const s = store(snapshot("1"));
      const { log, lines } = logger();
      const screen = await createProtectedTermsScreen({
        store: s.store,
        key: KEY,
        logger: log,
      });
      s.current = snapshot("2", ENTRIES, OTHER);
      expect(cats(await screen.screen("clean text"))).toEqual([
        "screen-failed",
      ]);
      expect(JSON.stringify(lines)).toContain(
        "content_screen.protected_terms_load_failed",
      );
    });

    it("an empty catalogue at runtime under strict mode is screen-failed", async () => {
      const s = store(snapshot("1"));
      const { log } = logger();
      const screen = await createProtectedTermsScreen({
        store: s.store,
        key: KEY,
        logger: log,
        complianceMode: "strict",
      });
      s.current = snapshot("2", []);
      expect(cats(await screen.screen("clean text"))).toEqual([
        "screen-failed",
      ]);
    });
  });

  describe("at startup", () => {
    it("refuses a list hashed with a different key", async () => {
      const s = store(snapshot("1", ENTRIES, OTHER));
      const { log } = logger();
      await expect(
        createProtectedTermsScreen({ store: s.store, key: KEY, logger: log }),
      ).rejects.toThrow(/key does not match/);
    });

    it("refuses when the catalogue cannot be read, without echoing the error", async () => {
      const s = store(snapshot("1"));
      s.failLoad = true;
      const { log } = logger();
      const err = await createProtectedTermsScreen({
        store: s.store,
        key: KEY,
        logger: log,
      }).catch((e: unknown) => e);
      expect(String(err)).toMatch(/could not load the protected-term lists/);
      expect(String(err)).not.toContain(SENTINEL);
    });

    it("an empty catalogue warns loudly and screens identifiers only", async () => {
      const s = store(snapshot("1", []));
      const { log, lines } = logger();
      const screen = await createProtectedTermsScreen({
        store: s.store,
        key: KEY,
        logger: log,
      });
      expect(screen.namesEnabled).toBe(false);
      expect(JSON.stringify(lines)).toContain(
        "content_screen.protected_terms_empty",
      );
      expect(cats(await screen.screen("SSN 078-05-1120"))).toEqual(["ssn"]);
    });

    it("refuses an empty catalogue under strict mode", async () => {
      const s = store(snapshot("1", []));
      const { log } = logger();
      await expect(
        createProtectedTermsScreen({
          store: s.store,
          key: KEY,
          logger: log,
          complianceMode: "strict",
        }),
      ).rejects.toThrow(/no active protected-term entries/);
    });

    it("a list with zero live variants counts as empty", async () => {
      const s = store({
        version: "1",
        lists: [
          {
            id: "l",
            keyId: keyIdOf(KEY),
            entries: 0,
            dropped: 0,
            variants: [],
          },
        ],
      });
      const { log } = logger();
      const screen = await createProtectedTermsScreen({
        store: s.store,
        key: KEY,
        logger: log,
      });
      expect(screen.namesEnabled).toBe(false);
    });
  });
});

describe("protected-term hasher", () => {
  it("hashes the mapped columns with the key and never returns plaintext", () => {
    const hasher = createProtectedTermHasher(KEY_HEX);
    expect(hasher.keyId).toBe(keyIdOf(KEY));
    const out = hasher.hashCsv(
      `Name,Notes\n"${SENTINEL}",ignored\n"Quillfeather, Avery",x\n`,
      ["Name"],
    );
    expect(out.entries).toBe(2);
    expect(out.variants.length).toBeGreaterThan(0);
    const flat = JSON.stringify(out).toLowerCase();
    for (const word of [
      "quorvandel",
      "brightspire",
      "quillfeather",
      "avery",
      "ignored",
    ]) {
      expect(flat).not.toContain(word);
    }
    expect(out.variants).toEqual(
      expect.arrayContaining(
        hashEntryVariants([{ entity: SENTINEL }], KEY).variants,
      ),
    );
  });

  it("reports a requested column the CSV lacks, and hashes nothing then", () => {
    const hasher = createProtectedTermHasher(KEY_HEX);
    expect(
      hasher.hashCsv(`Name,Code\n${SENTINEL},x\n`, ["Name", "Codename"]),
    ).toEqual({
      entries: 0,
      dropped: 0,
      variants: [],
      missingColumns: ["Codename"],
    });
    expect(
      hasher.hashCsv(`Name\n${SENTINEL}\n`, ["name"]).missingColumns,
    ).toEqual([]);
  });
});
