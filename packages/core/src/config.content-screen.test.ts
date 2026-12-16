import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";

const BASE_ENV = {
  DATABASE_URL: "postgres://u:p@localhost:5432/db",
  EMBEDDING_PROVIDER: "gemini",
  API_TOKENS: "tok1",
} as NodeJS.ProcessEnv;

/** Random-looking, deterministic 32-byte key (hex). */
const KEY = createHash("sha256").update("config-screen-key").digest("hex");
const STRICT = {
  ...BASE_ENV,
  COMPLIANCE_MODE: "strict",
  CONTENT_SCAN_PROVIDER: "ollama",
  CONTENT_SCAN_BASE_URL: "http://ollama.corp.internal:11434/v1",
  CONTENT_SCAN_MODEL: "llama3.2:3b",
  SENSITIVE_PATTERN_SETS: "us-identifiers",
} as NodeJS.ProcessEnv;
const DPA = { checkDpa: () => true };

describe("loadConfig — content screen", () => {
  it("defaults to identifier screening only, enforced at ingest", () => {
    const cfg = loadConfig({ ...BASE_ENV });
    expect(cfg.contentScreen).toEqual({
      provider: "none",
      listPath: undefined,
      listKey: undefined,
      url: undefined,
      token: undefined,
      timeoutMs: 10_000,
      ingestMode: "enforce",
    });
  });

  it("reads the hashed-list provider, path, key and report mode", () => {
    const cfg = loadConfig({
      ...BASE_ENV,
      SCREEN_PROVIDER: "hashed-list",
      SCREEN_LIST_PATH: "/secrets/c.term-list.json",
      SCREEN_LIST_KEY: KEY,
      SCREEN_INGEST_MODE: "report",
    });
    expect(cfg.contentScreen).toMatchObject({
      provider: "hashed-list",
      listPath: "/secrets/c.term-list.json",
      listKey: KEY,
      ingestMode: "report",
    });
  });

  it("refuses hashed-list without both the path and the key", () => {
    for (const extra of [
      { SCREEN_LIST_PATH: "/x.term-list.json" },
      { SCREEN_LIST_KEY: KEY },
      {},
    ]) {
      expect(() =>
        loadConfig({ ...BASE_ENV, SCREEN_PROVIDER: "hashed-list", ...extra }),
      ).toThrow(/requires SCREEN_LIST_PATH and SCREEN_LIST_KEY/);
    }
  });

  it("refuses a list path or key while the provider is not hashed-list", () => {
    expect(() =>
      loadConfig({ ...BASE_ENV, SCREEN_LIST_PATH: "/x.term-list.json" }),
    ).toThrow(/SCREEN_PROVIDER=none/);
    expect(() =>
      loadConfig({
        ...BASE_ENV,
        SCREEN_PROVIDER: "http",
        SCREEN_URL: "https://screen.example.test",
        SCREEN_LIST_KEY: KEY,
      }),
    ).toThrow(/SCREEN_PROVIDER=http/);
  });

  it("refuses an unknown provider or ingest mode", () => {
    expect(() =>
      loadConfig({ ...BASE_ENV, SCREEN_PROVIDER: "regex" }),
    ).toThrow();
    expect(() =>
      loadConfig({ ...BASE_ENV, SCREEN_INGEST_MODE: "warn" }),
    ).toThrow();
  });

  describe("protected-terms provider", () => {
    it("reads the provider and SCREEN_LIST_KEY (the one HMAC key)", () => {
      const cfg = loadConfig({
        ...BASE_ENV,
        SCREEN_PROVIDER: "protected-terms",
        SCREEN_LIST_KEY: KEY,
      });
      expect(cfg.contentScreen).toMatchObject({
        provider: "protected-terms",
        listKey: KEY,
        listPath: undefined,
      });
    });

    it("requires SCREEN_LIST_KEY", () => {
      expect(() =>
        loadConfig({ ...BASE_ENV, SCREEN_PROVIDER: "protected-terms" }),
      ).toThrow(/SCREEN_PROVIDER=protected-terms requires SCREEN_LIST_KEY/);
    });

    it("refuses a list file path or a screening URL alongside it", () => {
      expect(() =>
        loadConfig({
          ...BASE_ENV,
          SCREEN_PROVIDER: "protected-terms",
          SCREEN_LIST_KEY: KEY,
          SCREEN_LIST_PATH: "/x.term-list.json",
        }),
      ).toThrow(/SCREEN_LIST_PATH is set but SCREEN_PROVIDER=protected-terms/);
      expect(() =>
        loadConfig({
          ...BASE_ENV,
          SCREEN_PROVIDER: "protected-terms",
          SCREEN_LIST_KEY: KEY,
          SCREEN_URL: "https://screen.example.test",
        }),
      ).toThrow(/SCREEN_PROVIDER=protected-terms/);
    });
  });

  describe("SCREEN_LIST_KEY strength", () => {
    const weak = [
      ["too short", "ab".repeat(16)],
      ["not random", "ab".repeat(32)],
      ["not hex or base64 of 32 bytes", "password"],
      [
        "a passphrase",
        "correct horse battery staple rag system protected terms key",
      ],
      [
        "a passphrase without spaces",
        "correcthorsebatterystapleragsystemprotectedtermskey0123456789",
      ],
    ] as const;
    for (const provider of ["hashed-list", "protected-terms"] as const) {
      for (const [why, key] of weak) {
        it(`${provider}: refuses a key that is ${why}, without echoing it`, () => {
          let message = "";
          try {
            loadConfig({
              ...BASE_ENV,
              SCREEN_PROVIDER: provider,
              SCREEN_LIST_KEY: key,
              ...(provider === "hashed-list"
                ? { SCREEN_LIST_PATH: "/x.term-list.json" }
                : {}),
            });
          } catch (err) {
            message = String(err);
          }
          expect(message).toMatch(/SCREEN_LIST_KEY/);
          expect(message).not.toContain(key);
        });
      }
    }

    it("accepts hex:, base64: and bare forms of a random key", () => {
      const bytes = Buffer.from(KEY, "hex");
      for (const k of [
        KEY,
        `hex:${KEY}`,
        `base64:${bytes.toString("base64")}`,
        bytes.toString("base64"),
      ]) {
        expect(
          loadConfig({
            ...BASE_ENV,
            SCREEN_PROVIDER: "protected-terms",
            SCREEN_LIST_KEY: k,
          }).contentScreen?.listKey,
        ).toBe(k);
      }
    });
  });

  describe("http provider", () => {
    it("reads the URL, token and timeout", () => {
      const cfg = loadConfig({
        ...BASE_ENV,
        SCREEN_PROVIDER: "http",
        SCREEN_URL: "https://screen.example.test",
        SCREEN_TOKEN: "secret-token",
        SCREEN_TIMEOUT_MS: "2500",
      });
      expect(cfg.contentScreen).toMatchObject({
        provider: "http",
        url: "https://screen.example.test",
        token: "secret-token",
        timeoutMs: 2500,
      });
    });

    it("requires SCREEN_URL", () => {
      expect(() =>
        loadConfig({ ...BASE_ENV, SCREEN_PROVIDER: "http" }),
      ).toThrow(/requires SCREEN_URL/);
    });

    it("refuses a non-http URL and embedded credentials", () => {
      expect(() =>
        loadConfig({
          ...BASE_ENV,
          SCREEN_PROVIDER: "http",
          SCREEN_URL: "ftp://screen.example.test",
        }),
      ).toThrow(/http\(s\)/);
      expect(() =>
        loadConfig({
          ...BASE_ENV,
          SCREEN_PROVIDER: "http",
          SCREEN_URL: "https://u:p@screen.example.test",
        }),
      ).toThrow(/credentials/);
    });

    it("refuses a token over plain http to a non-loopback host", () => {
      expect(() =>
        loadConfig({
          ...BASE_ENV,
          SCREEN_PROVIDER: "http",
          SCREEN_URL: "http://screen.internal:8080",
          SCREEN_TOKEN: "secret-token",
        }),
      ).toThrow(/only sent over https/);
    });

    it("allows a token over plain http to a loopback host", () => {
      for (const url of [
        "http://localhost:8080",
        "http://127.0.0.1:8080",
        "http://[::1]:8080",
      ]) {
        expect(
          loadConfig({
            ...BASE_ENV,
            SCREEN_PROVIDER: "http",
            SCREEN_URL: url,
            SCREEN_TOKEN: "secret-token",
          }).contentScreen?.provider,
        ).toBe("http");
      }
    });

    it("refuses SCREEN_URL or SCREEN_TOKEN while the provider is not http", () => {
      expect(() =>
        loadConfig({ ...BASE_ENV, SCREEN_URL: "https://s.example.test" }),
      ).toThrow(/SCREEN_PROVIDER=none/);
      expect(() => loadConfig({ ...BASE_ENV, SCREEN_TOKEN: "t" })).toThrow(
        /SCREEN_PROVIDER=none/,
      );
    });
  });

  describe("deprecated CLASS_SCREEN_* vars", () => {
    it.each([
      [
        "CLASS_SCREEN_DICTIONARY_PATH",
        "/s/c.client-dictionary.json",
        /SCREEN_LIST_PATH/,
      ],
      ["CLASS_SCREEN_DICTIONARY_KEY", KEY, /SCREEN_LIST_KEY/],
      ["CLASS_SCREEN_INGEST_MODE", "enforce", /SCREEN_INGEST_MODE/],
    ])(
      "%s set fails boot naming its replacement",
      (name, value, replacement) => {
        expect(() => loadConfig({ ...BASE_ENV, [name]: value })).toThrow(
          new RegExp(`${name}`),
        );
        expect(() => loadConfig({ ...BASE_ENV, [name]: value })).toThrow(
          replacement,
        );
      },
    );

    it("fails boot even when the new vars are also set", () => {
      expect(() =>
        loadConfig({
          ...BASE_ENV,
          SCREEN_PROVIDER: "hashed-list",
          SCREEN_LIST_PATH: "/s/c.client-dictionary.json",
          SCREEN_LIST_KEY: KEY,
          CLASS_SCREEN_DICTIONARY_PATH: "/s/c.client-dictionary.json",
        }),
      ).toThrow(/CLASS_SCREEN_DICTIONARY_PATH/);
    });

    it("ignores a deprecated var left blank (an old env.example copy)", () => {
      expect(
        loadConfig({
          ...BASE_ENV,
          CLASS_SCREEN_DICTIONARY_PATH: "",
          CLASS_SCREEN_DICTIONARY_KEY: "  ",
        }).contentScreen?.provider,
      ).toBe("none");
    });
  });

  describe("COMPLIANCE_MODE=strict", () => {
    it("refuses SCREEN_PROVIDER=none", () => {
      expect(() => loadConfig({ ...STRICT }, DPA)).toThrow(
        /refuses SCREEN_PROVIDER=none/,
      );
    });

    it("refuses report mode", () => {
      expect(() =>
        loadConfig(
          {
            ...STRICT,
            SCREEN_PROVIDER: "hashed-list",
            SCREEN_LIST_PATH: "/s/c.term-list.json",
            SCREEN_LIST_KEY: KEY,
            SCREEN_INGEST_MODE: "report",
          },
          DPA,
        ),
      ).toThrow(/refuses SCREEN_INGEST_MODE=report/);
    });

    it("loads with protected-terms (entries are checked at boot, not here)", () => {
      expect(
        loadConfig(
          {
            ...STRICT,
            SCREEN_PROVIDER: "protected-terms",
            SCREEN_LIST_KEY: KEY,
          },
          DPA,
        ).contentScreen?.provider,
      ).toBe("protected-terms");
    });

    it("loads with hashed-list or http", () => {
      expect(
        loadConfig(
          {
            ...STRICT,
            SCREEN_PROVIDER: "hashed-list",
            SCREEN_LIST_PATH: "/s/c.term-list.json",
            SCREEN_LIST_KEY: KEY,
          },
          DPA,
        ).contentScreen?.provider,
      ).toBe("hashed-list");
      expect(
        loadConfig(
          {
            ...STRICT,
            SCREEN_PROVIDER: "http",
            SCREEN_URL: "https://screen.example.test",
          },
          DPA,
        ).contentScreen?.provider,
      ).toBe("http");
    });
  });
});
