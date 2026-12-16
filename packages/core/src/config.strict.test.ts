import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";

const BASE_ENV = {
  DATABASE_URL: "postgres://u:p@localhost:5432/db",
  EMBEDDING_PROVIDER: "gemini",
  API_TOKENS: "tok1",
} as NodeJS.ProcessEnv;

describe("loadConfig — strict SENSITIVE_PATTERN_SETS gate", () => {
  // The default set is identifiers only. A strict deployment must say
  // which sets it scans for, so an upgrade cannot silently drop a set it
  // relied on (e.g. us-tax, which used to be always on).
  const STRICT_READY = {
    ...BASE_ENV,
    COMPLIANCE_MODE: "strict",
    CONTENT_SCAN_PROVIDER: "ollama",
    CONTENT_SCAN_BASE_URL: "http://ollama.corp.internal:11434/v1",
    CONTENT_SCAN_MODEL: "llama3.2:3b",
    // A protected-term provider is also required under strict mode.
    SCREEN_PROVIDER: "hashed-list",
    SCREEN_LIST_PATH: "/secrets/terms.term-list.json",
    SCREEN_LIST_KEY:
      "5f0e8a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f6071829304a5b6c7",
  } as NodeJS.ProcessEnv;

  it.each([
    ["unset", undefined],
    ["empty", ""],
    ["blank", "  ,  "],
  ])("strict with SENSITIVE_PATTERN_SETS %s throws loud", (_label, value) => {
    const env = { ...STRICT_READY };
    if (value !== undefined) env.SENSITIVE_PATTERN_SETS = value;
    expect(() => loadConfig(env, { checkDpa: () => true })).toThrow(
      /COMPLIANCE_MODE=strict requires SENSITIVE_PATTERN_SETS to be set explicitly/,
    );
  });

  it.each(["us-identifiers", "us-identifiers,us-tax"])(
    "strict with SENSITIVE_PATTERN_SETS=%s loads",
    (value) => {
      const cfg = loadConfig(
        { ...STRICT_READY, SENSITIVE_PATTERN_SETS: value },
        { checkDpa: () => true },
      );
      expect(cfg.sensitivePatternSets).toEqual(value.split(","));
    },
  );

  it("none mode still defaults SENSITIVE_PATTERN_SETS to identifiers", () => {
    const cfg = loadConfig({ ...BASE_ENV });
    expect(cfg.sensitivePatternSets).toEqual(["us-identifiers"]);
  });

  // The approval record's `generation` block is checked only for the
  // `azure-openai` provider. The OpenAI SDK also works against an Azure
  // resource's /openai/v1 path, so `openai` + an Azure base URL would send the
  // retrieved context to Azure with no generation approval at all.
  describe("Azure-hosted GENERATION_BASE_URL", () => {
    const READY = {
      ...STRICT_READY,
      SENSITIVE_PATTERN_SETS: "us-identifiers",
      GENERATION_PROVIDER: "openai",
      GENERATION_MODEL: "gpt-5.4-mini",
      GENERATION_API_KEY: "k",
    } as NodeJS.ProcessEnv;

    it.each([
      "https://res.openai.azure.com/openai/v1",
      "https://res.cognitiveservices.azure.com/openai/v1",
      "https://res.services.ai.azure.com/openai/v1",
      "https://RES.OpenAI.Azure.com./openai/v1",
    ])("strict refuses %s", (url) => {
      expect(() =>
        loadConfig(
          { ...READY, GENERATION_BASE_URL: url },
          { checkDpa: () => true },
        ),
      ).toThrow(/GENERATION_PROVIDER=azure-openai/);
    });

    it("names the variable, never the URL", () => {
      try {
        loadConfig(
          {
            ...READY,
            GENERATION_BASE_URL:
              "https://secret-res.openai.azure.com/openai/v1",
          },
          { checkDpa: () => true },
        );
      } catch (e) {
        expect((e as Error).message).toContain("GENERATION_BASE_URL");
        expect((e as Error).message).not.toContain("secret-res");
        return;
      }
      throw new Error("expected throw");
    });

    // The schema rejects it before the gate runs; the gate's own catch is a
    // fail-closed backstop should that validation ever loosen.
    it("strict refuses an unparseable GENERATION_BASE_URL", () => {
      expect(() =>
        loadConfig(
          { ...READY, GENERATION_BASE_URL: "not a url" },
          { checkDpa: () => true },
        ),
      ).toThrow();
    });

    it("strict still accepts a self-hosted generator", () => {
      const cfg = loadConfig(
        { ...READY, GENERATION_BASE_URL: "http://vllm.corp.internal:8000/v1" },
        { checkDpa: () => true },
      );
      expect(cfg.generation?.baseURL).toBe("http://vllm.corp.internal:8000/v1");
    });

    it("outside strict mode the Azure base URL is not refused", () => {
      const cfg = loadConfig({
        ...BASE_ENV,
        GENERATION_PROVIDER: "openai",
        GENERATION_MODEL: "gpt-5.4-mini",
        GENERATION_API_KEY: "k",
        GENERATION_BASE_URL: "https://res.openai.azure.com/openai/v1",
      } as NodeJS.ProcessEnv);
      expect(cfg.generation?.provider).toBe("openai");
    });
  });
});

// `client-data` was this mode's name before it became `strict`. It is still
// honoured, with a warning, so an upgraded deployment keeps its gates instead
// of crash-looping on an unknown value. It must never mean `none`.
describe("loadConfig — COMPLIANCE_MODE=client-data (deprecated alias)", () => {
  it("is read as strict and warns to rename it", () => {
    const warnings: string[] = [];
    const cfg = loadConfig(
      {
        ...BASE_ENV,
        COMPLIANCE_MODE: "client-data",
        CONTENT_SCAN_PROVIDER: "ollama",
        CONTENT_SCAN_BASE_URL: "http://ollama.corp.internal:11434/v1",
        CONTENT_SCAN_MODEL: "llama3.2:3b",
        SCREEN_PROVIDER: "hashed-list",
        SCREEN_LIST_PATH: "/secrets/terms.term-list.json",
        SCREEN_LIST_KEY:
          "5f0e8a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f6071829304a5b6c7",
        SENSITIVE_PATTERN_SETS: "us-identifiers",
      } as NodeJS.ProcessEnv,
      { checkDpa: () => true, warn: (m) => warnings.push(m) },
    );
    expect(cfg.complianceMode).toBe("strict");
    expect(warnings).toContain(
      "COMPLIANCE_MODE=client-data is deprecated; set COMPLIANCE_MODE=strict. " +
        "It is still honoured as strict.",
    );
  });

  it("keeps every strict gate (here: the DPA check)", () => {
    expect(() =>
      loadConfig(
        { ...BASE_ENV, COMPLIANCE_MODE: "client-data" },
        { checkDpa: () => false, warn: () => {} },
      ),
    ).toThrow(/COMPLIANCE_MODE=strict requires a signed DPA/);
  });

  it("rejects an unknown mode rather than falling back to none", () => {
    expect(() =>
      loadConfig({ ...BASE_ENV, COMPLIANCE_MODE: "strictt" }),
    ).toThrow();
  });
});
