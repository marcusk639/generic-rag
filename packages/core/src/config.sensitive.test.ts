import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";

const BASE_ENV = {
  DATABASE_URL: "postgres://u:p@localhost:5432/db",
  EMBEDDING_PROVIDER: "gemini",
  API_TOKENS: "tok1",
  GENERATION_PROVIDER: "gemini",
  GENERATION_MODEL: "gemini-2.5-flash",
} as NodeJS.ProcessEnv;

function load(env: NodeJS.ProcessEnv) {
  const warnings: string[] = [];
  const cfg = loadConfig(
    { ...BASE_ENV, ...env },
    { warn: (m) => warnings.push(m) },
  );
  return { cfg, warnings };
}

describe("loadConfig — GENERATION_TRI_POLICY deprecated alias", () => {
  it("still honours the old name, and warns that it is deprecated", () => {
    const { cfg, warnings } = load({ GENERATION_TRI_POLICY: "warn" });

    expect(cfg.generation?.sensitivePolicy).toBe("warn");
    expect(cfg.deprecatedEnvAliases).toEqual(["GENERATION_TRI_POLICY"]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/GENERATION_TRI_POLICY is deprecated/);
    expect(warnings[0]).toMatch(/GENERATION_SENSITIVE_POLICY/);
  });

  it("prefers the new name when both are set, and says the old one is ignored", () => {
    const { cfg, warnings } = load({
      GENERATION_TRI_POLICY: "off",
      GENERATION_SENSITIVE_POLICY: "warn",
    });

    expect(cfg.generation?.sensitivePolicy).toBe("warn");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/ignored/);
  });

  it("records nothing and warns nothing for a migrated deployment", () => {
    const { cfg, warnings } = load({ GENERATION_SENSITIVE_POLICY: "warn" });

    expect(cfg.deprecatedEnvAliases).toEqual([]);
    expect(warnings).toEqual([]);
  });

  // The alias is recorded even when generation is not configured, so the
  // runtime's upgrade notice still sees it on a worker-only deployment.
  it("records the alias when generation is not configured", () => {
    const warnings: string[] = [];
    const cfg = loadConfig(
      {
        DATABASE_URL: "postgres://u:p@localhost:5432/db",
        EMBEDDING_PROVIDER: "gemini",
        API_TOKENS: "tok1",
        GENERATION_TRI_POLICY: "block",
      } as NodeJS.ProcessEnv,
      { warn: (m) => warnings.push(m) },
    );

    expect(cfg.generation).toBeUndefined();
    expect(cfg.deprecatedEnvAliases).toEqual(["GENERATION_TRI_POLICY"]);
  });
});

// The top-level copy is what the services read, so it must exist on a
// search-only deployment and must equal what the generator is given.
describe("loadConfig — top-level sensitivePolicy", () => {
  const NO_GENERATION = {
    DATABASE_URL: "postgres://u:p@localhost:5432/db",
    EMBEDDING_PROVIDER: "gemini",
    API_TOKENS: "tok1",
  } as NodeJS.ProcessEnv;

  function loadWithoutGeneration(env: NodeJS.ProcessEnv) {
    return loadConfig({ ...NO_GENERATION, ...env }, { warn: () => {} });
  }

  it("defaults to block with and without generation configured", () => {
    const withGeneration = load({}).cfg;
    expect(withGeneration.sensitivePolicy).toBe("block");
    expect(withGeneration.generation?.sensitivePolicy).toBe("block");

    const without = loadWithoutGeneration({});
    expect(without.generation).toBeUndefined();
    expect(without.sensitivePolicy).toBe("block");
  });

  it("parses GENERATION_SENSITIVE_POLICY with and without generation configured", () => {
    const withGeneration = load({ GENERATION_SENSITIVE_POLICY: "warn" }).cfg;
    expect(withGeneration.sensitivePolicy).toBe("warn");
    expect(withGeneration.generation?.sensitivePolicy).toBe("warn");

    const without = loadWithoutGeneration({
      GENERATION_SENSITIVE_POLICY: "off",
    });
    expect(without.generation).toBeUndefined();
    expect(without.sensitivePolicy).toBe("off");
  });

  it("honours the deprecated GENERATION_TRI_POLICY alias with and without generation", () => {
    const withGeneration = load({ GENERATION_TRI_POLICY: "warn" }).cfg;
    expect(withGeneration.sensitivePolicy).toBe("warn");
    expect(withGeneration.generation?.sensitivePolicy).toBe("warn");

    const without = loadWithoutGeneration({ GENERATION_TRI_POLICY: "warn" });
    expect(without.generation).toBeUndefined();
    expect(without.sensitivePolicy).toBe("warn");
  });

  it("prefers the new name over the alias at top level too", () => {
    const { cfg } = load({
      GENERATION_TRI_POLICY: "off",
      GENERATION_SENSITIVE_POLICY: "warn",
    });
    expect(cfg.sensitivePolicy).toBe("warn");
    expect(cfg.generation?.sensitivePolicy).toBe("warn");
  });

  // A search-only deployment now fails boot on a typo too: config.generation
  // used to be the only place the value was parsed.
  it("rejects an invalid value with and without generation configured", () => {
    expect(() => load({ GENERATION_SENSITIVE_POLICY: "warning" })).toThrow();
    expect(() =>
      loadWithoutGeneration({ GENERATION_SENSITIVE_POLICY: "warning" }),
    ).toThrow();
    expect(() =>
      loadWithoutGeneration({ GENERATION_TRI_POLICY: "permissive" }),
    ).toThrow();
  });
});

describe("loadConfig — SENSITIVE_PATTERN_SETS", () => {
  it("defaults to identifiers only", () => {
    expect(load({}).cfg.sensitivePatternSets).toEqual(["us-identifiers"]);
  });

  it("treats a blank value as unset", () => {
    expect(
      load({ SENSITIVE_PATTERN_SETS: " , " }).cfg.sensitivePatternSets,
    ).toEqual(["us-identifiers"]);
  });

  it("parses the opt-in tax set from a comma list", () => {
    expect(
      load({ SENSITIVE_PATTERN_SETS: "us-identifiers, us-tax" }).cfg
        .sensitivePatternSets,
    ).toEqual(["us-identifiers", "us-tax"]);
  });

  // A typo must fail the boot, not silently drop the set it misspelled.
  it("rejects an unknown set name", () => {
    expect(() =>
      load({ SENSITIVE_PATTERN_SETS: "us-identifiers,us-taxes" }),
    ).toThrow();
  });
});
