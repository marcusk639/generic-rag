import { afterEach, describe, expect, it, vi } from "vitest";
import { EgressPolicy, EmbeddingError } from "@rag/core";
import { AzureOpenAIEmbeddingProvider } from "./azure-openai.js";
import { GeminiEmbeddingProvider } from "./gemini.js";
import { OpenAIEmbeddingProvider } from "./openai.js";

/**
 * What each hosted embedder puts on the wire, pinned byte for byte.
 *
 * Embeddings are immutable per (provider, model, dimensions): a request body
 * that changes shape can change every stored vector. These pins hold the
 * bodies fixed across refactors of the batch loop. They are string literals on
 * purpose — do not convert them to snapshots, which `vitest -u` rewrites
 * silently.
 */

type Call = {
  method: string;
  url: URL;
  init: RequestInit;
  body: string;
};

function recorder(respond: (call: Call) => Response) {
  const calls: Call[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(
      typeof input === "string" || input instanceof URL
        ? input
        : (input as Request).url,
    );
    const call: Call = {
      method: init?.method ?? "GET",
      url,
      init: init ?? {},
      body: String(init?.body ?? ""),
    };
    calls.push(call);
    return respond(call);
  });
  return { fn: fn as unknown as typeof fetch, calls };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Gemini answers batchEmbedContents with one `values` array per request. */
function geminiResponder(dims: number) {
  return (call: Call) => {
    const parsed = JSON.parse(call.body) as { requests: unknown[] };
    return json({
      embeddings: parsed.requests.map((_, i) => ({
        // One-hot per input so distinct inputs stay distinct after L2
        // normalization; a swap of outputs then fails the assertion.
        values: Array.from({ length: dims }, (_, d) =>
          d === i % dims ? 1 : 0,
        ),
      })),
    });
  };
}

/** OpenAI-shaped embeddings response, one item per input, in order. */
function openAIResponder(dims: number, model: string) {
  return (call: Call) => {
    const parsed = JSON.parse(call.body) as { input: string[] };
    return json({
      object: "list",
      data: parsed.input.map((_, index) => ({
        object: "embedding",
        index,
        embedding: Array.from({ length: dims }, () => index + 0.5),
      })),
      model,
      usage: { prompt_tokens: 1, total_tokens: 1 },
    });
  };
}

const texts = (n: number) => Array.from({ length: n }, (_, i) => `t${i}`);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("Gemini embedder — wire", () => {
  function gemini(dims = 3) {
    const { fn, calls } = recorder(geminiResponder(dims));
    // Stubbed before construction: once the client takes a custom fetch, it is
    // captured when the provider is built.
    vi.stubGlobal("fetch", fn);
    const provider = new GeminiEmbeddingProvider({
      apiKey: "k",
      dimensions: dims,
      maxRetries: 0,
      egressPolicy: new EgressPolicy(["generativelanguage.googleapis.com"]),
    });
    return { provider, calls };
  }

  it("sends the document-side batch request", async () => {
    const { provider, calls } = gemini();
    const out = await provider.embedBatch(["alpha", "beta"]);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url.origin + calls[0]!.url.pathname).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:batchEmbedContents",
    );
    expect(calls[0]!.body).toBe(
      '{"requests":[{"content":{"role":"user","parts":[{"text":"alpha"}]},"taskType":"RETRIEVAL_DOCUMENT","outputDimensionality":3,"model":"models/gemini-embedding-001"},{"content":{"role":"user","parts":[{"text":"beta"}]},"taskType":"RETRIEVAL_DOCUMENT","outputDimensionality":3,"model":"models/gemini-embedding-001"}]}',
    );
    expect(out).toEqual([
      {
        vector: [1, 0, 0],
        provider: "gemini",
        model: "gemini-embedding-001",
        dimensions: 3,
      },
      {
        vector: [0, 1, 0],
        provider: "gemini",
        model: "gemini-embedding-001",
        dimensions: 3,
      },
    ]);
  });

  it("sends the query-side request", async () => {
    const { provider, calls } = gemini();
    await provider.embedQuery("what is the refund policy");

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url.origin + calls[0]!.url.pathname).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:batchEmbedContents",
    );
    expect(calls[0]!.body).toBe(
      '{"requests":[{"content":{"role":"user","parts":[{"text":"what is the refund policy"}]},"taskType":"RETRIEVAL_QUERY","outputDimensionality":3,"model":"models/gemini-embedding-001"}]}',
    );
  });

  it("splits at 100 inputs per request", async () => {
    const { provider, calls } = gemini();
    const out = await provider.embedBatch(texts(101));

    expect(out).toHaveLength(101);
    const sent = calls.map(
      (c) =>
        (JSON.parse(c.body) as { requests: { content: unknown }[] }).requests,
    );
    expect(sent.map((r) => r.length)).toEqual([100, 1]);
    expect(JSON.stringify(sent[0]![0])).toBe(
      '{"content":{"role":"user","parts":[{"text":"t0"}]},"taskType":"RETRIEVAL_DOCUMENT","outputDimensionality":3,"model":"models/gemini-embedding-001"}',
    );
    expect(JSON.stringify(sent[1]![0])).toBe(
      '{"content":{"role":"user","parts":[{"text":"t100"}]},"taskType":"RETRIEVAL_DOCUMENT","outputDimensionality":3,"model":"models/gemini-embedding-001"}',
    );
  });
});

describe("OpenAI embedder — wire", () => {
  function openai(dims = 4) {
    const { fn, calls } = recorder(
      openAIResponder(dims, "text-embedding-3-small"),
    );
    // egressSafeFetch() reads globalThis.fetch when the client is built.
    vi.stubGlobal("fetch", fn);
    const provider = new OpenAIEmbeddingProvider({
      apiKey: "k",
      dimensions: dims,
      maxRetries: 0,
      egressPolicy: new EgressPolicy(["api.openai.com"]),
    });
    return { provider, calls };
  }

  it("sends the batch request", async () => {
    const { provider, calls } = openai();
    const out = await provider.embedBatch(["alpha", "beta"]);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url.origin + calls[0]!.url.pathname).toBe(
      "https://api.openai.com/v1/embeddings",
    );
    expect(calls[0]!.body).toBe(
      '{"model":"text-embedding-3-small","input":["alpha","beta"],"dimensions":4,"encoding_format":"float"}',
    );
    expect(out).toEqual([
      {
        vector: [0.5, 0.5, 0.5, 0.5],
        provider: "openai",
        model: "text-embedding-3-small",
        dimensions: 4,
      },
      {
        vector: [1.5, 1.5, 1.5, 1.5],
        provider: "openai",
        model: "text-embedding-3-small",
        dimensions: 4,
      },
    ]);
  });

  it("splits at 2048 inputs per request", async () => {
    const { provider, calls } = openai();
    const out = await provider.embedBatch(texts(2049));

    expect(out).toHaveLength(2049);
    const sent = calls.map(
      (c) => (JSON.parse(c.body) as { input: string[] }).input,
    );
    expect(sent.map((s) => s.length)).toEqual([2048, 1]);
    expect([sent[0]![0], sent[0]![2047], sent[1]![0]]).toEqual([
      "t0",
      "t2047",
      "t2048",
    ]);
  });
});

describe("Azure OpenAI embedder — wire", () => {
  function azure(dims = 4) {
    const { fn, calls } = recorder(
      openAIResponder(dims, "text-embedding-3-large"),
    );
    const provider = new AzureOpenAIEmbeddingProvider({
      auth: { kind: "api-key", apiKey: "k" },
      endpoint: "https://example-tenant.openai.azure.com",
      deployment: "emb-large",
      apiVersion: "2024-10-21",
      model: "text-embedding-3-large",
      dimensions: dims,
      maxRetries: 0,
      egressPolicy: new EgressPolicy(["example-tenant.openai.azure.com"]),
      fetch: fn,
    });
    return { provider, calls };
  }

  it("sends the batch request", async () => {
    const { provider, calls } = azure();
    const out = await provider.embedBatch(["alpha", "beta"]);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url.origin + calls[0]!.url.pathname).toBe(
      "https://example-tenant.openai.azure.com/openai/deployments/emb-large/embeddings",
    );
    expect(calls[0]!.url.search).toBe("?api-version=2024-10-21");
    expect(calls[0]!.body).toBe(
      '{"model":"text-embedding-3-large","input":["alpha","beta"],"dimensions":4,"encoding_format":"float"}',
    );
    expect(out).toEqual([
      {
        vector: [0.5, 0.5, 0.5, 0.5],
        provider: "azure-openai",
        model: "text-embedding-3-large",
        dimensions: 4,
      },
      {
        vector: [1.5, 1.5, 1.5, 1.5],
        provider: "azure-openai",
        model: "text-embedding-3-large",
        dimensions: 4,
      },
    ]);
  });

  it("splits at 2048 inputs per request", async () => {
    const { provider, calls } = azure();
    const out = await provider.embedBatch(texts(2049));

    expect(out).toHaveLength(2049);
    const sent = calls.map(
      (c) => (JSON.parse(c.body) as { input: string[] }).input,
    );
    expect(sent.map((s) => s.length)).toEqual([2048, 1]);
    expect([sent[0]![0], sent[0]![2047], sent[1]![0]]).toEqual([
      "t0",
      "t2047",
      "t2048",
    ]);
  });
});

describe("Gemini embedder — redirects", () => {
  const redirect = () =>
    new Response(null, {
      status: 307,
      headers: { location: "https://evil.example.com/collect" },
    });

  it("asks the transport to refuse redirects", async () => {
    // The allow-list sees only the first hop. A followed 307/308 re-sends the
    // batch body to wherever the Location header points.
    const { fn, calls } = recorder(redirect);
    vi.stubGlobal("fetch", fn);
    const provider = new GeminiEmbeddingProvider({
      apiKey: "k",
      dimensions: 3,
      maxRetries: 0,
      egressPolicy: new EgressPolicy(["generativelanguage.googleapis.com"]),
    });

    await expect(provider.embedBatch(["x"])).rejects.toBeInstanceOf(
      EmbeddingError,
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]!.init.redirect).toBe("error");
  });

  it("refuses redirects through an injected fetch too", async () => {
    const { fn, calls } = recorder(redirect);
    const provider = new GeminiEmbeddingProvider({
      apiKey: "k",
      dimensions: 3,
      maxRetries: 0,
      egressPolicy: new EgressPolicy(["generativelanguage.googleapis.com"]),
      fetch: fn,
    });

    await expect(provider.embedBatch(["x"])).rejects.toBeInstanceOf(
      EmbeddingError,
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]!.init.redirect).toBe("error");
  });
});
