import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ComplianceError,
  EgressPolicy,
  EmbeddingError,
  ValidationError,
  type Config,
} from "@rag/core";
import { createEmbeddingProvider } from "./factory.js";
import { AzureOpenAIEmbeddingProvider } from "./azure-openai.js";

type Rec = Record<string, unknown>;

// Only the managed-identity tests reach @azure/identity; the double records
// what the factory asked for and hands back a fixed token.
const identity = vi.hoisted(() => ({
  credentialArgs: [] as unknown[][],
  scopes: [] as unknown[],
}));
vi.mock("@azure/identity", () => ({
  ManagedIdentityCredential: class {
    constructor(...args: unknown[]) {
      identity.credentialArgs.push(args);
    }
  },
  getBearerTokenProvider: (_credential: unknown, scope: unknown) => {
    identity.scopes.push(scope);
    return async () => "mi-token";
  },
}));

function validRecord(over: Rec = {}): Rec {
  return {
    vendor: "Microsoft",
    service: "Azure OpenAI",
    dpa: { reference: "DPA-2026-001", date: "2026-01-15" },
    endpoint: "https://example-tenant.openai.azure.com",
    deployment: "emb-large",
    model: "text-embedding-3-large",
    dimensions: 768,
    region: "eastus2",
    deploymentType: "standard",
    modifiedAbuseMonitoring: {
      reference: "MAM-2026-007",
      date: "2026-01-20",
      contentLogging: false,
    },
    disclosureBasis: {
      kind: "exception",
      citation: "Example Reg. 1.23-4",
      opinion: "counsel-memo-2026-02",
    },
    approvals: [
      { role: "partner", name: "A Partner", date: "2026-02-01" },
      { role: "counsel", name: "B Counsel", date: "2026-02-02" },
      { role: "qualified-individual", name: "C QI", date: "2026-02-03" },
    ],
    reviewDue: "2027-02-01",
    ...over,
  };
}

function azureCfg(
  over: Partial<Config["embedding"]> = {},
): Config["embedding"] {
  return {
    provider: "azure-openai",
    apiKey: "secret-key",
    model: "text-embedding-3-large",
    dimensions: 768,
    maxRetries: 0,
    requestsPerMinute: 0,
    azure: {
      endpoint: "https://example-tenant.openai.azure.com",
      deployment: "emb-large",
      apiVersion: "2024-10-21",
      region: "eastus2",
      deploymentType: "standard",
    },
    ...over,
  } as Config["embedding"];
}

const NOW = new Date("2026-10-26T12:00:00Z");
const egressPolicy = new EgressPolicy(["example-tenant.openai.azure.com"]);

const strictMode = (extra: Rec = {}) => ({
  complianceMode: "strict" as const,
  egressPolicy,
  now: () => NOW,
  ...extra,
});

function fetchReturning(model: string) {
  const fn = vi.fn(async (_u: unknown, init?: RequestInit) => {
    const input = JSON.parse(String(init?.body)).input as string[];
    return new Response(
      JSON.stringify({
        data: input.map((_, index) => ({
          index,
          embedding: Array.from({ length: 768 }, () => 0.1),
        })),
        model,
        usage: { prompt_tokens: 1, total_tokens: 1 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  });
  vi.stubGlobal("fetch", fn);
  return fn;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("createEmbeddingProvider compliance gate", () => {
  it("strict refuses gemini and openai, naming both permitted providers", () => {
    for (const provider of ["gemini", "openai"] as const) {
      expect(() =>
        createEmbeddingProvider(
          { ...azureCfg(), provider } as Config["embedding"],
          { complianceMode: "strict" },
        ),
      ).toThrow(
        `COMPLIANCE_MODE=strict requires EMBEDDING_PROVIDER=local or ` +
          `azure-openai (with a passing approval record), ` +
          `but provider is "${provider}". ` +
          `Sending embeddings to an external API would disclose restricted data.`,
      );
    }
  });

  it("names AZURE_OPENAI_EMBEDDING_DEPLOYMENT when azure settings are absent", () => {
    const cfg = { ...azureCfg(), azure: undefined } as Config["embedding"];
    expect(() => createEmbeddingProvider(cfg)).toThrow(
      /AZURE_OPENAI_EMBEDDING_DEPLOYMENT/,
    );
  });

  it("strict refuses azure-openai when the record is missing", () => {
    const readApproval = () => {
      throw new ComplianceError(
        "Azure OpenAI vendor approval record is missing",
      );
    };
    expect(() =>
      createEmbeddingProvider(azureCfg(), strictMode({ readApproval })),
    ).toThrow(ComplianceError);
  });

  it("strict refuses azure-openai when the record mismatches", () => {
    const readApproval = () => validRecord({ deployment: "other" });
    expect(() =>
      createEmbeddingProvider(azureCfg(), strictMode({ readApproval })),
    ).toThrow(/deployment/);
    expect(() =>
      createEmbeddingProvider(azureCfg(), strictMode({ readApproval })),
    ).toThrow(ComplianceError);
  });

  it("strict reads the record once, from the configured file", () => {
    const readApproval = vi.fn(() => validRecord());
    const cfg = azureCfg();
    cfg.azure = { ...cfg.azure!, approvalFile: "/etc/rec.json" };
    createEmbeddingProvider(cfg, strictMode({ readApproval }));
    expect(readApproval).toHaveBeenCalledTimes(1);
    expect(readApproval).toHaveBeenCalledWith("/etc/rec.json");
  });

  it("strict allows azure-openai with a valid record, wraps it with the query screen", async () => {
    const fetchSpy = fetchReturning("text-embedding-3-large");
    const p = createEmbeddingProvider(
      azureCfg(),
      strictMode({ readApproval: () => validRecord() }),
    );
    expect(p).not.toBeInstanceOf(AzureOpenAIEmbeddingProvider);
    await expect(p.embedQuery!("refund for 123-45-6789")).rejects.toThrow(
      ComplianceError,
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    await expect(p.embedQuery!("refund policy")).resolves.toMatchObject({
      dimensions: 768,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("strict query screen uses the deployment's sensitivePatternSets", async () => {
    // A contextual us-tax match with no identifier in it.
    const taxOnly = "what was the Form 1040 refund of $5,000 about?";
    const withTax = createEmbeddingProvider(
      azureCfg(),
      strictMode({
        readApproval: () => validRecord(),
        sensitivePatternSets: ["us-identifiers", "us-tax"],
      }),
    );
    const fetchSpy = fetchReturning("text-embedding-3-large");
    await expect(withTax.embedQuery!(taxOnly)).rejects.toThrow(ComplianceError);
    expect(fetchSpy).not.toHaveBeenCalled();

    const identifiersOnly = createEmbeddingProvider(
      azureCfg(),
      strictMode({
        readApproval: () => validRecord(),
        sensitivePatternSets: ["us-identifiers"],
      }),
    );
    await expect(identifiersOnly.embedQuery!(taxOnly)).resolves.toMatchObject({
      dimensions: 768,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("strict enforces the record's model as the expected response model", async () => {
    fetchReturning("text-embedding-3-large-2");
    const p = createEmbeddingProvider(
      azureCfg(),
      strictMode({ readApproval: () => validRecord() }),
    );
    await expect(p.embedQuery!("refund policy")).rejects.toThrow(
      EmbeddingError,
    );
  });

  it("strict uses the record's responseModel when present", async () => {
    fetchReturning("text-embedding-3-large-2");
    const p = createEmbeddingProvider(
      azureCfg(),
      strictMode({
        readApproval: () =>
          validRecord({ responseModel: "text-embedding-3-large-2" }),
      }),
    );
    await expect(p.embedQuery!("refund policy")).resolves.toMatchObject({
      dimensions: 768,
    });
  });

  it("strict passes reviewDue warnings to warn", () => {
    const warn = vi.fn();
    createEmbeddingProvider(
      azureCfg(),
      strictMode({
        readApproval: () => validRecord({ reviewDue: "2026-11-05" }),
        warn,
      }),
    );
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toMatch(/reviewDue/);
  });

  it("outside strict mode azure-openai needs no record and is not wrapped", () => {
    const readApproval = vi.fn();
    const p = createEmbeddingProvider(azureCfg(), {
      egressPolicy,
      readApproval,
    });
    expect(p).toBeInstanceOf(AzureOpenAIEmbeddingProvider);
    expect(readApproval).not.toHaveBeenCalled();
  });

  it("outside strict mode azure-openai without key or settings throws ValidationError", () => {
    expect(() =>
      createEmbeddingProvider(azureCfg({ apiKey: undefined }), {}),
    ).toThrow(/AZURE_OPENAI_API_KEY/);
    expect(() =>
      createEmbeddingProvider(azureCfg({ azure: undefined }), {}),
    ).toThrow(ValidationError);
  });

  it("local is still allowed under strict mode", () => {
    vi.stubEnv("HF_CACHE_DIR", "/tmp/hf-cache");
    const p = createEmbeddingProvider(
      {
        provider: "local",
        model: "Xenova/bge-base-en-v1.5",
        dimensions: 768,
      } as Config["embedding"],
      { complianceMode: "strict" },
    );
    expect(p.name).toMatch(/local/);
  });
});

describe("createEmbeddingProvider azure-openai auth mode", () => {
  const miCfg = (over: Rec = {}) => {
    const cfg = azureCfg({ apiKey: undefined });
    cfg.azure = { ...cfg.azure!, auth: "managed-identity", ...over };
    return cfg;
  };

  afterEach(() => {
    identity.credentialArgs.length = 0;
    identity.scopes.length = 0;
  });

  it("managed-identity mode builds without an API key and sends the identity's token", async () => {
    const fetchSpy = fetchReturning("text-embedding-3-large");
    const p = createEmbeddingProvider(miCfg(), { egressPolicy });
    expect(p).toBeInstanceOf(AzureOpenAIEmbeddingProvider);
    await p.embed("hello");
    const init = fetchSpy.mock.calls[0]![1];
    const h = new Headers(init?.headers);
    expect(h.get("authorization")).toBe("Bearer mi-token");
    expect(h.get("api-key")).toBeNull();
    expect(identity.scopes).toEqual([
      "https://cognitiveservices.azure.com/.default",
    ]);
  });

  it("requests the US Government Cognitive Services scope when AZURE_CLOUD=usgovernment", async () => {
    fetchReturning("text-embedding-3-large");
    await createEmbeddingProvider(miCfg(), {
      egressPolicy,
      azureCloud: "usgovernment",
    }).embed("a");
    expect(identity.scopes).toEqual([
      "https://cognitiveservices.azure.us/.default",
    ]);
  });

  it("passes AZURE_CLIENT_ID to the credential, and omits it when unset", async () => {
    fetchReturning("text-embedding-3-large");
    await createEmbeddingProvider(miCfg({ managedIdentityClientId: "abc" }), {
      egressPolicy,
    }).embed("a");
    await createEmbeddingProvider(miCfg(), { egressPolicy }).embed("b");
    expect(identity.credentialArgs).toEqual([[{ clientId: "abc" }], []]);
  });

  it("builds the credential once, on the first embed", async () => {
    fetchReturning("text-embedding-3-large");
    const p = createEmbeddingProvider(miCfg(), { egressPolicy });
    expect(identity.credentialArgs).toEqual([]);
    await p.embed("a");
    await p.embed("b");
    expect(identity.credentialArgs).toHaveLength(1);
  });

  it("api-key mode without a key still throws", () => {
    const cfg = azureCfg({ apiKey: undefined });
    cfg.azure = { ...cfg.azure!, auth: "api-key" };
    expect(() => createEmbeddingProvider(cfg, {})).toThrow(
      new ValidationError(
        "AZURE_OPENAI_API_KEY required for azure-openai provider",
      ),
    );
    expect(identity.credentialArgs).toEqual([]);
  });

  it("strict with managed identity and no approval record throws before any token request", () => {
    const readApproval = () => {
      throw new ComplianceError(
        "Azure OpenAI vendor approval record is missing",
      );
    };
    expect(() =>
      createEmbeddingProvider(miCfg(), strictMode({ readApproval })),
    ).toThrow(ComplianceError);
    expect(identity.credentialArgs).toEqual([]);
  });

  it("strict with managed identity and a valid record sends the identity's bearer token", async () => {
    const fetchSpy = fetchReturning("text-embedding-3-large");
    const p = createEmbeddingProvider(
      miCfg(),
      strictMode({ readApproval: () => validRecord() }),
    );
    // Wrapped with the query screen, as in api-key mode.
    expect(p).not.toBeInstanceOf(AzureOpenAIEmbeddingProvider);
    await p.embedQuery!("refund policy");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const h = new Headers(fetchSpy.mock.calls[0]![1]?.headers);
    expect(h.get("authorization")).toBe("Bearer mi-token");
    expect(h.get("api-key")).toBeNull();
  });
});

describe("createEmbeddingProvider azure-openai response-model warning", () => {
  it("outside strict mode, threads warn so a differing response model is reported, not thrown", async () => {
    fetchReturning("text-embedding-3-small");
    const warn = vi.fn();
    const p = createEmbeddingProvider(azureCfg(), { egressPolicy, warn });
    await expect(p.embed("a")).resolves.toMatchObject({ dimensions: 768 });
    await p.embed("b");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toMatch(
      /response model differs from the configured model/,
    );
  });

  it("outside strict mode, a versioned response model is not reported", async () => {
    fetchReturning("text-embedding-3-large-2");
    const warn = vi.fn();
    await createEmbeddingProvider(azureCfg(), { egressPolicy, warn }).embed(
      "a",
    );
    expect(warn).not.toHaveBeenCalled();
  });
});
