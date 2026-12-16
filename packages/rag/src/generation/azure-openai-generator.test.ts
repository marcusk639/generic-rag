import { describe, expect, it, vi } from "vitest";
import type { ComposedSystemPrompt, RetrievalResult } from "@rag/core";
import { ComplianceError, EgressError, EgressPolicy } from "@rag/core";
import {
  AzureOpenAIGenerator,
  type AzureOpenAIGeneratorOptions,
} from "./azure-openai-generator.js";
import {
  buildPrompt,
  CONTENT_FILTER_NOTICE,
  createGenerator,
  TRUNCATION_NOTICE,
} from "./generator.js";
import { composeSystemPrompt } from "../prompts/compose.js";

const ENDPOINT = "https://my-resource.openai.azure.com";
const HOST = "my-resource.openai.azure.com";
const QUESTION = "how do I open a new client";
const CONTEXT = [
  {
    text: "# Intake SOP › Step 1\nOpen the client record.",
    score: 1,
    denseScore: 0.9,
    sparseScore: 0,
    document: { id: "d", title: "Intake SOP", sourceId: "s", metadata: {} },
    chunk: { id: "c", ordinal: 0, headingPath: ["Step 1"] },
  },
] as unknown as RetrievalResult[];
const PROMPT = buildPrompt(QUESTION, CONTEXT);
const SYSTEM: ComposedSystemPrompt = composeSystemPrompt(null);

const base: AzureOpenAIGeneratorOptions = {
  auth: { kind: "api-key", apiKey: "azure-key" },
  endpoint: ENDPOINT,
  deployment: "gen-deploy",
  apiVersion: "2024-10-21",
  model: "gpt-5.4-mini",
  maxOutputTokens: 1234,
  egressPolicy: new EgressPolicy([HOST]),
  sensitivePolicy: "warn",
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const client = (gen: unknown): any => (gen as { client: unknown }).client;

function stubbed(opts: AzureOpenAIGeneratorOptions = base) {
  const gen = new AzureOpenAIGenerator(opts);
  const create = vi.fn(async (params: { stream?: boolean }) =>
    params.stream
      ? (async function* () {
          yield {
            choices: [{ delta: { content: "ok" }, finish_reason: "stop" }],
          };
        })()
      : { choices: [{ message: { content: "ok" }, finish_reason: "stop" }] },
  );
  client(gen).chat.completions.create = create;
  return { gen, create };
}

async function collect(stream: AsyncIterable<string>): Promise<string> {
  let out = "";
  for await (const t of stream) out += t;
  return out;
}

const messages = [
  { role: "system", content: SYSTEM.text },
  { role: "user", content: PROMPT },
];

describe("AzureOpenAIGenerator request shape", () => {
  it("answer(): max_completion_tokens, no temperature, no max_tokens", async () => {
    const { gen, create } = stubbed();
    await gen.answer(QUESTION, CONTEXT, SYSTEM);
    // GPT-5-series reasoning models reject `temperature` and `max_tokens`;
    // every model on the allowed list accepts this shape.
    expect(create).toHaveBeenCalledWith({
      model: "gpt-5.4-mini",
      max_completion_tokens: 1234,
      messages,
    });
  });

  it("answerStream(): same shape with stream: true", async () => {
    const { gen, create } = stubbed();
    expect(await collect(gen.answerStream(QUESTION, CONTEXT, SYSTEM))).toBe(
      "ok",
    );
    expect(create).toHaveBeenCalledWith({
      model: "gpt-5.4-mini",
      max_completion_tokens: 1234,
      stream: true,
      messages,
    });
  });

  it("complete(): bare prompt, no sampling parameters", async () => {
    const { gen, create } = stubbed();
    expect(await gen.complete("rewrite this")).toBe("ok");
    expect(create).toHaveBeenCalledWith({
      model: "gpt-5.4-mini",
      messages: [{ role: "user", content: "rewrite this" }],
    });
  });

  it("omits max_completion_tokens when no ceiling is configured", async () => {
    const { maxOutputTokens: _drop, ...noCeiling } = base;
    const { gen, create } = stubbed(noCeiling);
    await gen.answer(QUESTION, CONTEXT, SYSTEM);
    expect(create.mock.calls[0]![0]).not.toHaveProperty(
      "max_completion_tokens",
    );
  });
});

describe("AzureOpenAIGenerator truncation and stream completion", () => {
  it("appends the truncation notice when finish_reason is length", async () => {
    const onTruncated = vi.fn();
    const gen = new AzureOpenAIGenerator({ ...base, onTruncated });
    client(gen).chat.completions.create = vi.fn().mockResolvedValue({
      choices: [{ message: { content: "partial" }, finish_reason: "length" }],
    });
    const result = await gen.answer(QUESTION, CONTEXT, SYSTEM);
    expect(result.answer).toBe(`partial${TRUNCATION_NOTICE}`);
    expect(onTruncated).toHaveBeenCalledOnce();
  });

  it("fails a stream that ends with no finish reason", async () => {
    const gen = new AzureOpenAIGenerator(base);
    client(gen).chat.completions.create = vi.fn().mockResolvedValue(
      (async function* () {
        yield { choices: [{ delta: { content: "half" } }] };
      })(),
    );
    await expect(
      collect(gen.answerStream(QUESTION, CONTEXT, SYSTEM)),
    ).rejects.toMatchObject({ code: "GENERATION_INCOMPLETE" });
  });
});

describe("AzureOpenAIGenerator content filter", () => {
  it("marks an answer the content filter stopped, instead of passing it off as complete", async () => {
    const onContentFiltered = vi.fn();
    const gen = new AzureOpenAIGenerator({ ...base, onContentFiltered });
    client(gen).chat.completions.create = vi.fn().mockResolvedValue({
      choices: [
        { message: { content: null }, finish_reason: "content_filter" },
      ],
    });
    const result = await gen.answer(QUESTION, CONTEXT, SYSTEM);
    expect(result.answer).toBe(CONTENT_FILTER_NOTICE.trimStart());
    expect(onContentFiltered).toHaveBeenCalledOnce();
  });

  it("appends the notice when a stream is stopped by the filter", async () => {
    const onContentFiltered = vi.fn();
    const gen = new AzureOpenAIGenerator({ ...base, onContentFiltered });
    client(gen).chat.completions.create = vi.fn().mockResolvedValue(
      (async function* () {
        yield { choices: [{ delta: { content: "part" } }] };
        yield { choices: [{ delta: {}, finish_reason: "content_filter" }] };
      })(),
    );
    expect(await collect(gen.answerStream(QUESTION, CONTEXT, SYSTEM))).toBe(
      `part${CONTENT_FILTER_NOTICE}`,
    );
    expect(onContentFiltered).toHaveBeenCalledOnce();
  });
});

describe("AzureOpenAIGenerator pre-flight", () => {
  it("refuses a disallowed host on the streaming path before any call", async () => {
    const { gen, create } = stubbed({
      ...base,
      egressPolicy: new EgressPolicy(["api.openai.com"]),
    });
    await expect(
      collect(gen.answerStream(QUESTION, CONTEXT, SYSTEM)),
    ).rejects.toBeInstanceOf(EgressError);
    expect(create).not.toHaveBeenCalled();
  });

  it("screen() drops a chunk carrying an identifier", async () => {
    const { gen } = stubbed();
    const tainted = {
      ...CONTEXT[0]!,
      chunk: { ...CONTEXT[0]!.chunk, id: "c2" },
      text: "Client SSN 123-45-6789 on file.",
    } as RetrievalResult;
    expect(await gen.screen(QUESTION, [CONTEXT[0]!, tainted])).toEqual([
      CONTEXT[0],
    ]);
  });

  it("refuses a host outside the egress allow-list before any call", async () => {
    const { gen, create } = stubbed({
      ...base,
      egressPolicy: new EgressPolicy(["api.openai.com"]),
    });
    await expect(gen.answer(QUESTION, CONTEXT, SYSTEM)).rejects.toBeInstanceOf(
      EgressError,
    );
    await expect(gen.complete("x")).rejects.toBeInstanceOf(EgressError);
    expect(create).not.toHaveBeenCalled();
  });

  it("blocks an identifying pattern before any call", async () => {
    const { gen, create } = stubbed();
    await expect(gen.complete("SSN 123-45-6789")).rejects.toBeInstanceOf(
      ComplianceError,
    );
    expect(create).not.toHaveBeenCalled();
  });
});

describe("AzureOpenAIGenerator wire", () => {
  function wire(auth: AzureOpenAIGeneratorOptions["auth"]) {
    const fetch = vi.fn(
      async (_url: string | URL | Request, _init?: RequestInit) =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    const gen = new AzureOpenAIGenerator({ ...base, auth, fetch });
    return { gen, fetch };
  }

  it("calls the deployment path on the configured resource with the api-key header", async () => {
    const { gen, fetch } = wire({ kind: "api-key", apiKey: "azure-key" });
    await gen.complete("hello");
    const [url, init] = fetch.mock.calls[0]!;
    const parsed = new URL(String(url));
    expect(parsed.host).toBe(HOST);
    expect(parsed.pathname).toBe(
      "/openai/deployments/gen-deploy/chat/completions",
    );
    expect(parsed.searchParams.get("api-version")).toBe("2024-10-21");
    const headers = new Headers(init?.headers);
    expect(headers.get("api-key")).toBe("azure-key");
    expect(headers.get("authorization")).toBeNull();
    // egressSafeFetch: the allow-list only vouches for the first hop.
    expect(init?.redirect).toBe("error");
  });

  it("sends an Entra bearer token in managed-identity mode, never an api-key", async () => {
    const getToken = vi.fn().mockResolvedValue("entra-token");
    const { gen, fetch } = wire({ kind: "token", getToken });
    await gen.complete("hello");
    const headers = new Headers(fetch.mock.calls[0]![1]?.headers);
    expect(headers.get("authorization")).toBe("Bearer entra-token");
    expect(headers.get("api-key")).toBeNull();
    expect(getToken).toHaveBeenCalled();
  });
});

describe("AzureOpenAIGenerator construction", () => {
  it.each([
    ["an http endpoint", { endpoint: "http://my-resource.openai.azure.com" }],
    ["a malformed endpoint", { endpoint: "not a url" }],
    ["an empty deployment", { deployment: "" }],
    ["an empty apiVersion", { apiVersion: "" }],
    ["an empty api key", { auth: { kind: "api-key", apiKey: "" } }],
  ] as const)("rejects %s", (_label, override) => {
    expect(
      () =>
        new AzureOpenAIGenerator({
          ...base,
          ...(override as Partial<AzureOpenAIGeneratorOptions>),
        }),
    ).toThrow(/Azure OpenAI/);
  });

  it.each([
    ["an http endpoint", { endpoint: "http://my-resource.openai.azure.com" }],
    ["an empty deployment", { deployment: "" }],
    ["an empty apiVersion", { apiVersion: "" }],
  ] as const)(
    "never names the key or endpoint host when rejecting %s",
    (_label, override) => {
      let message = "";
      try {
        new AzureOpenAIGenerator({ ...base, ...override });
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toMatch(/Azure OpenAI/);
      expect(message).not.toContain("azure-key");
      expect(message).not.toContain("my-resource");
    },
  );
});

describe("createGenerator azure-openai", () => {
  const azure = {
    endpoint: ENDPOINT,
    deployment: "gen-deploy",
    apiVersion: "2024-10-21",
  };

  it("builds an AzureOpenAIGenerator in api-key mode", () => {
    const gen = createGenerator({
      provider: "azure-openai",
      model: "gpt-5.4-mini",
      apiKey: "azure-key",
      azure: { ...azure, auth: "api-key" },
      egressPolicy: new EgressPolicy([HOST]),
    });
    expect(gen).toBeInstanceOf(AzureOpenAIGenerator);
  });

  it("builds without a key in managed-identity mode", () => {
    const gen = createGenerator({
      provider: "azure-openai",
      model: "gpt-5.4-mini",
      apiKey: "",
      azure: { ...azure, auth: "managed-identity" },
      egressPolicy: new EgressPolicy([HOST]),
    });
    expect(gen).toBeInstanceOf(AzureOpenAIGenerator);
  });

  it("throws without the azure settings", () => {
    expect(() =>
      createGenerator({
        provider: "azure-openai",
        model: "gpt-5.4-mini",
        apiKey: "azure-key",
      }),
    ).toThrow(/AZURE_OPENAI_ENDPOINT/);
  });

  it("refuses GENERATION_BASE_URL — the Azure endpoint is the host", () => {
    expect(() =>
      createGenerator({
        provider: "azure-openai",
        model: "gpt-5.4-mini",
        apiKey: "azure-key",
        baseURL: "http://localhost:11434/v1",
        azure: { ...azure, auth: "api-key" },
      }),
    ).toThrow(/baseURL/);
  });
});

describe("createGenerator azure-openai under COMPLIANCE_MODE=strict", () => {
  const settings = {
    endpoint: ENDPOINT,
    deployment: "gen-deploy",
    apiVersion: "2024-10-21",
    auth: "api-key" as const,
  };
  const record = {
    vendor: "Microsoft",
    service: "Azure OpenAI",
    dpa: { reference: "DPA-1", date: "2026-01-15" },
    endpoint: ENDPOINT,
    region: "eastus2",
    modifiedAbuseMonitoring: {
      reference: "MAM-1",
      date: "2026-01-20",
      contentLogging: false,
    },
    disclosureBasis: { kind: "consent", procedure: "client consent form" },
    approvals: [
      { role: "partner", name: "A", date: "2026-02-01" },
      { role: "counsel", name: "B", date: "2026-02-02" },
      { role: "qualified-individual", name: "C", date: "2026-02-03" },
    ],
    reviewDue: "2027-02-01",
    generation: {
      deployment: "gen-deploy",
      model: "gpt-5.4-mini",
      deploymentType: "datazone-us",
    },
  };
  const now = () => new Date("2026-10-26T12:00:00Z");
  const build = (
    readApproval: (path: string) => unknown,
    extra: Record<string, unknown> = {},
  ) =>
    createGenerator({
      provider: "azure-openai",
      model: "gpt-5.4-mini",
      apiKey: "azure-key",
      azure: settings,
      egressPolicy: new EgressPolicy([HOST]),
      complianceMode: "strict",
      readApproval,
      now,
      ...extra,
    });

  it("builds when the record's generation block covers the deployment", () => {
    const read = vi.fn(() => record);
    expect(build(read)).toBeInstanceOf(AzureOpenAIGenerator);
    expect(read).toHaveBeenCalledWith(
      "docs/compliance/vendor-azure-openai.json",
    );
  });

  it("reads AZURE_OPENAI_APPROVAL_FILE when configured", () => {
    const read = vi.fn(() => record);
    createGenerator({
      provider: "azure-openai",
      model: "gpt-5.4-mini",
      apiKey: "azure-key",
      azure: { ...settings, approvalFile: "records/azure.json" },
      egressPolicy: new EgressPolicy([HOST]),
      complianceMode: "strict",
      readApproval: read,
      now,
    });
    expect(read).toHaveBeenCalledWith("records/azure.json");
  });

  it("refuses a record that does not cover generation", () => {
    const { generation: _omit, ...embeddingOnly } = record;
    expect(() => build(() => embeddingOnly)).toThrow(ComplianceError);
  });

  it("refuses when the record cannot be read", () => {
    expect(() =>
      build(() => {
        throw new ComplianceError("missing");
      }),
    ).toThrow(ComplianceError);
  });

  it("passes review-due warnings to warn", () => {
    const warn = vi.fn();
    build(() => ({ ...record, reviewDue: "2026-11-10" }), { warn });
    expect(warn).toHaveBeenCalledOnce();
  });

  it("does not read the record outside strict mode", () => {
    const read = vi.fn(() => record);
    build(read, { complianceMode: "none" });
    expect(read).not.toHaveBeenCalled();
  });
});
