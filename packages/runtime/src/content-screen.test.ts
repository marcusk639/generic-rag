import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Logger } from "pino";
import { screenKeyProblem, type Config } from "@rag/core";
import {
  buildHashedDictionaryFile,
  hashEntryVariants,
  keyIdOf,
  parseDictionaryKey,
} from "@rag/term-screen";
import type { ProtectedTermStore } from "./protected-terms-screen.js";
import { buildContentScreen } from "./content-screen.js";

const KEY_HEX = createHash("sha256").update("runtime-test-key").digest("hex");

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

function listFile(format?: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), "rt-cs-"));
  const file = path.join(dir, "t.term-list.json");
  const contents = buildHashedDictionaryFile(
    [{ first: "Avery", last: "Quillfeather" }],
    parseDictionaryKey(KEY_HEX),
  );
  writeFileSync(
    file,
    JSON.stringify(format ? { ...contents, format } : contents),
  );
  return file;
}

const hashedList = (
  listPath: string,
  listKey = KEY_HEX,
): Config["contentScreen"] => ({
  provider: "hashed-list",
  listPath,
  listKey,
  timeoutMs: 10_000,
  ingestMode: "enforce",
});

describe("buildContentScreen — hashed-list", () => {
  it("loads the list and screens protected terms and identifiers, async", async () => {
    const { log, lines } = logger();
    const screen = await buildContentScreen(hashedList(listFile()), log);
    expect(screen.namesEnabled).toBe(true);
    const pending = screen.screen("Spoke with Avery Quillfeather");
    expect(pending).toBeInstanceOf(Promise);
    expect((await pending).map((h) => h.category)).toEqual(["protected-term"]);
    expect(
      (await screen.screen("SSN 078-05-1120")).map((h) => h.category),
    ).toEqual(["ssn"]);
    expect(JSON.stringify(lines)).not.toMatch(
      new RegExp(`quillfeather|${KEY_HEX}`, "i"),
    );
  });

  it("loads a list written in the legacy class-screen format", async () => {
    const { log } = logger();
    const screen = await buildContentScreen(
      hashedList(listFile("class-screen/hashed-dictionary@1")),
      log,
    );
    expect(
      (await screen.screen("Avery Quillfeather")).map((h) => h.category),
    ).toEqual(["protected-term"]);
  });

  it("stops startup on the wrong key", async () => {
    const { log } = logger();
    await expect(
      buildContentScreen(
        hashedList(
          listFile(),
          createHash("sha256").update("other-key").digest("hex"),
        ),
        log,
      ),
    ).rejects.toThrow(/key does not match/);
  });

  it("stops startup on a missing file", async () => {
    const { log } = logger();
    await expect(
      buildContentScreen(hashedList("/nonexistent/x.term-list.json"), log),
    ).rejects.toThrow(/unreadable/);
  });

  it("stops startup when hashed-list has no path or key (hand-built config)", async () => {
    const { log } = logger();
    await expect(
      buildContentScreen(
        { ...hashedList(listFile())!, listKey: undefined },
        log,
      ),
    ).rejects.toThrow(/SCREEN_LIST_KEY/);
  });
});

describe("buildContentScreen — none", () => {
  it("screens identifiers only, with a warning, when no provider is configured", async () => {
    for (const cfg of [
      undefined,
      {
        provider: "none",
        timeoutMs: 10_000,
        ingestMode: "enforce",
      } as Config["contentScreen"],
    ]) {
      const { log } = logger();
      const screen = await buildContentScreen(cfg, log);
      expect(screen.namesEnabled).toBe(false);
      expect(log.warn).toHaveBeenCalledWith(
        expect.objectContaining({ marker: "content_screen.names_disabled" }),
        expect.stringMatching(/SCREEN_PROVIDER/),
      );
      expect(
        (await screen.screen("SSN 078-05-1120")).map((h) => h.category),
      ).toEqual(["ssn"]);
      expect(await screen.screen("Avery Quillfeather")).toEqual([]);
    }
  });

  it("refuses provider none under COMPLIANCE_MODE=strict (hand-built config)", async () => {
    const { log } = logger();
    await expect(
      buildContentScreen(undefined, log, { complianceMode: "strict" }),
    ).rejects.toThrow(/strict/);
  });
});

describe("buildContentScreen — protected-terms", () => {
  const cfg: Config["contentScreen"] = {
    provider: "protected-terms",
    listKey: KEY_HEX,
    timeoutMs: 10_000,
    ingestMode: "enforce",
  };
  const store = (withEntries: boolean): ProtectedTermStore => {
    const key = parseDictionaryKey(KEY_HEX);
    const lists = withEntries
      ? [
          {
            id: "l1",
            keyId: keyIdOf(key),
            entries: 1,
            dropped: 0,
            variants: hashEntryVariants(
              [{ first: "Avery", last: "Quillfeather" }],
              key,
            ).variants,
          },
        ]
      : [];
    return {
      version: async () => "1",
      load: async () => ({ version: "1", lists }),
    };
  };

  it("screens the database lists and passes the canary self-test", async () => {
    const { log, lines } = logger();
    const screen = await buildContentScreen(cfg, log, {
      protectedTerms: store(true),
    });
    expect(screen.namesEnabled).toBe(true);
    expect(
      (await screen.screen("Avery Quillfeather")).map((h) => h.category),
    ).toEqual(["protected-term"]);
    expect(JSON.stringify(lines)).not.toMatch(
      new RegExp(`quillfeather|${KEY_HEX}`, "i"),
    );
  });

  it("an empty catalogue boots identifiers-only with a loud warning", async () => {
    const { log } = logger();
    const screen = await buildContentScreen(cfg, log, {
      protectedTerms: store(false),
    });
    expect(screen.namesEnabled).toBe(false);
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ marker: "content_screen.names_disabled" }),
      expect.any(String),
    );
  });

  it("refuses an empty catalogue under strict mode", async () => {
    const { log } = logger();
    await expect(
      buildContentScreen(cfg, log, {
        protectedTerms: store(false),
        complianceMode: "strict",
      }),
    ).rejects.toThrow(/no active protected-term entries/);
  });

  it("refuses to start without the database store or the key (hand-built config)", async () => {
    const { log } = logger();
    await expect(buildContentScreen(cfg, log)).rejects.toThrow(
      /protected-terms needs the database/,
    );
    await expect(
      buildContentScreen({ ...cfg!, listKey: undefined }, log, {
        protectedTerms: store(true),
      }),
    ).rejects.toThrow(/SCREEN_LIST_KEY/);
  });

  it("refuses a weak key at load, as config parsing does", async () => {
    const { log } = logger();
    await expect(
      buildContentScreen({ ...cfg!, listKey: "ab".repeat(32) }, log, {
        protectedTerms: store(true),
      }),
    ).rejects.toThrow(/random/);
  });
});

describe("SCREEN_LIST_KEY rules: config parsing and the loader agree", () => {
  const sha = (s: string) => createHash("sha256").update(s).digest();
  const candidates = [
    sha("a").toString("hex"),
    `hex:${sha("b").toString("hex")}`,
    `base64:${sha("c").toString("base64")}`,
    sha("d").toString("base64"),
    "ab".repeat(32),
    "ab".repeat(16),
    sha("e").toString("hex").slice(0, 62),
    "password",
    "correct horse battery staple rag system protected terms key",
    "correcthorsebatterystapleragsystemprotectedtermskey0123456789",
    `${sha("f").toString("base64")}!`,
    sha("g").toString("base64").replace(/=+$/, ""),
    `hex:${sha("h").toString("hex")}zz`,
    `base64:${sha("i").toString("base64url")}`,
    sha("j").toString("hex").toUpperCase(),
    `${sha("k").toString("base64")}\n`,
    "",
    "   ",
    Buffer.alloc(32, 7).toString("base64"),
    Buffer.from(Array.from({ length: 40 }, (_, i) => i % 16)).toString("hex"),
    Buffer.from(Array.from({ length: 40 }, (_, i) => i % 15)).toString("hex"),
  ];
  for (const raw of candidates) {
    it(`agrees on ${JSON.stringify(raw.slice(0, 12))}…`, () => {
      let loaderOk = true;
      try {
        parseDictionaryKey(raw);
      } catch {
        loaderOk = false;
      }
      expect(screenKeyProblem(raw) === null).toBe(loaderOk);
    });
  }
});
