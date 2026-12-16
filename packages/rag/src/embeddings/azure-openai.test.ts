import { afterEach, describe, expect, it, vi } from "vitest";
import { EgressError, EgressPolicy, EmbeddingError } from "@rag/core";
import {
  AzureOpenAIEmbeddingProvider,
  responseModelMatches,
} from "./azure-openai.js";

type Call = { url: URL; init: RequestInit; body: Record<string, unknown> };

const vec = (n: number, seed = 0.1) => Array.from({ length: n }, () => seed);

function stub(
  respond: (call: Call) => Response = (c) => {
    const input = c.body["input"] as string[];
    return json({
      data: input.map((_, index) => ({ index, embedding: vec(768) })),
      model: "text-embedding-3-large",
      usage: { prompt_tokens: 1, total_tokens: 1 },
    });
  },
) {
  const calls: Call[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(
      typeof input === "string" || input instanceof URL
        ? input
        : (input as Request).url,
    );
    const call: Call = {
      url,
      init: init ?? {},
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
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

function provider(
  over: Partial<ConstructorParameters<typeof AzureOpenAIEmbeddingProvider>[0]>,
  fetchStub: typeof fetch,
) {
  return new AzureOpenAIEmbeddingProvider({
    auth: { kind: "api-key", apiKey: "secret-key" },
    endpoint: "https://example-tenant.openai.azure.com",
    deployment: "emb-large",
    apiVersion: "2024-10-21",
    model: "text-embedding-3-large",
    dimensions: 768,
    maxRetries: 0,
    egressPolicy: new EgressPolicy(["example-tenant.openai.azure.com"]),
    fetch: fetchStub,
    ...over,
  });
}

afterEach(() => vi.unstubAllEnvs());

describe("AzureOpenAIEmbeddingProvider", () => {
  it("calls only the configured host with the deployment and dimensions", async () => {
    const { fn, calls } = stub();
    const e = await provider({}, fn).embed("hello");
    expect(calls).toHaveLength(1);
    const c = calls[0]!;
    expect(c.url.host).toBe("example-tenant.openai.azure.com");
    expect(c.url.pathname).toContain(
      "/openai/deployments/emb-large/embeddings",
    );
    expect(c.url.searchParams.get("api-version")).toBe("2024-10-21");
    expect(c.body["dimensions"]).toBe(768);
    expect(new Headers(c.init.headers).get("api-key")).toBe("secret-key");
    expect(e).toMatchObject({
      provider: "azure-openai",
      model: "text-embedding-3-large",
      dimensions: 768,
    });
    expect(e.vector).toHaveLength(768);
  });

  it("normalizes a trailing slash on the endpoint", async () => {
    const { fn, calls } = stub();
    await provider(
      { endpoint: "https://example-tenant.openai.azure.com/" },
      fn,
    ).embed("x");
    expect(calls[0]!.url.pathname).toBe(
      "/openai/deployments/emb-large/embeddings",
    );
  });

  it("ignores AZURE_OPENAI_ENDPOINT, OPENAI_API_VERSION and OPENAI_BASE_URL env", async () => {
    vi.stubEnv("AZURE_OPENAI_ENDPOINT", "https://evil.example.com");
    vi.stubEnv("OPENAI_API_VERSION", "1999-01-01");
    vi.stubEnv("OPENAI_BASE_URL", "https://evil.example.com/v1");
    vi.stubEnv("AZURE_OPENAI_API_KEY", "env-key");
    const { fn, calls } = stub();
    await provider({}, fn).embed("hello");
    const c = calls[0]!;
    expect(c.url.host).toBe("example-tenant.openai.azure.com");
    expect(c.url.searchParams.get("api-version")).toBe("2024-10-21");
    expect(new Headers(c.init.headers).get("api-key")).toBe("secret-key");
  });

  it("rejects a non-https endpoint without echoing it", () => {
    const { fn } = stub();
    let message = "";
    try {
      provider({ endpoint: "http://example-tenant.openai.azure.com" }, fn);
    } catch (e) {
      expect(e).toBeInstanceOf(EmbeddingError);
      message = (e as Error).message;
    }
    expect(message).toMatch(/endpoint/);
    expect(message).not.toContain("example-tenant");
  });

  it("does not log request bodies when OPENAI_LOG=debug is set", async () => {
    vi.stubEnv("OPENAI_LOG", "debug");
    vi.stubEnv("OPENAI_ORG_ID", "org-from-env");
    vi.stubEnv("OPENAI_PROJECT_ID", "proj-from-env");
    const spies = (["log", "debug", "info", "warn", "error"] as const).map(
      (m) => vi.spyOn(console, m).mockImplementation(() => {}),
    );
    try {
      const { fn, calls } = stub();
      await provider({}, fn).embed("SENSITIVE-INPUT-TEXT");
      const logged = spies
        .flatMap((s) => s.mock.calls)
        .map((args) => JSON.stringify(args));
      expect(logged.filter((l) => l.includes("SENSITIVE-INPUT-TEXT"))).toEqual(
        [],
      );
      // The SDK's debug logger never prints the body itself; what proves the
      // env is ignored is that no debug-level request logging happens at all.
      expect(spies[1]!.mock.calls).toEqual([]);
      expect(spies[2]!.mock.calls).toEqual([]);
      const h = new Headers(calls[0]!.init.headers);
      expect(h.get("openai-organization")).toBeNull();
      expect(h.get("openai-project")).toBeNull();
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
  });

  it("refuses a host not in the egress allow-list before any fetch", async () => {
    const { fn } = stub();
    const p = provider(
      { egressPolicy: new EgressPolicy(["other.example"]) },
      fn,
    );
    await expect(p.embed("x")).rejects.toBeInstanceOf(EgressError);
    expect(fn).not.toHaveBeenCalled();
  });

  it("rejects a vector of the wrong length without leaking contents", async () => {
    const { fn } = stub(() =>
      json({
        data: [{ index: 0, embedding: vec(1536, 0.777) }],
        model: "text-embedding-3-large",
        usage: {},
      }),
    );
    const err = await provider({}, fn)
      .embed("x")
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EmbeddingError);
    const msg = (err as Error).message;
    expect(msg).not.toContain("0.777");
    expect(msg).not.toContain("example-tenant.openai.azure.com");
    expect(msg).not.toContain("secret-key");
  });

  it("rejects an unexpected response model when expectedResponseModel is set", async () => {
    const { fn } = stub();
    const p = provider({ expectedResponseModel: "text-embedding-3-small" }, fn);
    await expect(p.embed("x")).rejects.toBeInstanceOf(EmbeddingError);
  });

  it("accepts the expected response model", async () => {
    const { fn } = stub();
    const p = provider({ expectedResponseModel: "text-embedding-3-large" }, fn);
    await expect(p.embed("x")).resolves.toMatchObject({ dimensions: 768 });
  });

  it("does not throw on a different model when expectedResponseModel is unset", async () => {
    const { fn } = stub(() =>
      json({
        data: [{ index: 0, embedding: vec(768) }],
        model: "anything-else",
        usage: {},
      }),
    );
    await expect(provider({}, fn).embed("x")).resolves.toBeDefined();
  });

  it("preserves input order in embedBatch", async () => {
    const { fn } = stub(() =>
      json({
        data: [
          { index: 2, embedding: vec(768, 0.3) },
          { index: 0, embedding: vec(768, 0.1) },
          { index: 1, embedding: vec(768, 0.2) },
        ],
        model: "text-embedding-3-large",
        usage: {},
      }),
    );
    const out = await provider({}, fn).embedBatch(["a", "b", "c"]);
    expect(out.map((e) => e.vector[0])).toEqual([0.1, 0.2, 0.3]);
  });

  it("embedQuery delegates to embed", async () => {
    const { fn, calls } = stub();
    const e = await provider({}, fn).embedQuery("q");
    expect(calls[0]!.body["input"]).toEqual(["q"]);
    expect(e.vector).toHaveLength(768);
  });

  it("returns [] for an empty batch without a request", async () => {
    const { fn } = stub();
    await expect(provider({}, fn).embedBatch([])).resolves.toEqual([]);
    expect(fn).not.toHaveBeenCalled();
  });

  it("does not follow redirects, even through an injected fetch", async () => {
    const { fn, calls } = stub(
      () =>
        new Response(null, {
          status: 307,
          headers: { location: "https://evil.example.com/x" },
        }),
    );
    await expect(provider({}, fn).embed("x")).rejects.toBeInstanceOf(
      EmbeddingError,
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]!.init.redirect).toBe("error");
  });

  it("throws EmbeddingError naming the missing option, never values", () => {
    const { fn } = stub();
    for (const key of ["apiKey", "endpoint", "deployment", "apiVersion"]) {
      let err: unknown;
      try {
        provider(
          key === "apiKey"
            ? { auth: { kind: "api-key", apiKey: "" } }
            : { [key]: "" },
          fn,
        );
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(EmbeddingError);
      expect((err as Error).message).toContain(key);
    }
  });
});

describe("AzureOpenAIEmbeddingProvider token auth", () => {
  const tokenAuth = (getToken: () => Promise<string>) => ({
    auth: { kind: "token" as const, getToken },
  });

  it("sends a bearer token and no api-key header in token mode", async () => {
    const { fn, calls } = stub();
    await provider(
      tokenAuth(async () => "tok-1"),
      fn,
    ).embed("hello");
    expect(calls).toHaveLength(1);
    const h = new Headers(calls[0]!.init.headers);
    expect(h.get("authorization")).toBe("Bearer tok-1");
    expect(h.get("api-key")).toBeNull();
  });

  it("asks for a fresh token on every request", async () => {
    const { fn, calls } = stub();
    const getToken = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce("tok-1")
      .mockResolvedValueOnce("tok-2");
    const p = provider(tokenAuth(getToken), fn);
    await p.embed("one");
    await p.embed("two");
    expect(calls).toHaveLength(2);
    expect(new Headers(calls[0]!.init.headers).get("authorization")).toBe(
      "Bearer tok-1",
    );
    expect(new Headers(calls[1]!.init.headers).get("authorization")).toBe(
      "Bearer tok-2",
    );
  });

  it("token failure surfaces as an embedding error, without the inner error's text", async () => {
    const { fn } = stub();
    const p = provider(
      tokenAuth(() => Promise.reject(new Error("identity endpoint down"))),
      fn,
    );
    const err = await p.embed("x").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EmbeddingError);
    // Nor anywhere on the cause chain: pino's err serializer logs every
    // cause's message (messageWithCauses).
    const messages: string[] = [];
    for (let e: unknown = err; e instanceof Error; e = e.cause) {
      messages.push(e.message);
    }
    expect(messages.join(" | ")).not.toContain("identity endpoint down");
    expect(fn).not.toHaveBeenCalled();
  });

  it("ignores a stray AZURE_OPENAI_API_KEY env in token mode", async () => {
    vi.stubEnv("AZURE_OPENAI_API_KEY", "env-key");
    const { fn, calls } = stub();
    await provider(
      tokenAuth(async () => "tok-1"),
      fn,
    ).embed("hello");
    const h = new Headers(calls[0]!.init.headers);
    expect(h.get("authorization")).toBe("Bearer tok-1");
    expect(h.get("api-key")).toBeNull();
  });
});

describe("AzureOpenAIEmbeddingProvider response-model warning (outside strict mode)", () => {
  const WARNING =
    "Azure OpenAI response model differs from the configured model; " +
    "chunks may be labelled with the wrong model";

  const answering = (model: string) =>
    stub((c) => {
      const input = c.body["input"] as string[];
      return json({
        data: input.map((_, index) => ({ index, embedding: vec(768) })),
        model,
        usage: {},
      });
    });

  it("warns once per provider instance, naming neither model", async () => {
    const warn = vi.fn();
    const { fn } = answering("text-embedding-3-small");
    const p = provider({ warn }, fn);
    await p.embed("one");
    await p.embed("two");
    expect(warn).toHaveBeenCalledTimes(1);
    const message = warn.mock.calls[0]![0] as string;
    expect(message).toBe(WARNING);
    expect(message).not.toContain("text-embedding-3-small");
    expect(message).not.toContain("text-embedding-3-large");
    // A second instance warns again: the state is per provider.
    await provider({ warn }, fn).embed("three");
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it.each([
    "text-embedding-3-large",
    "text-embedding-3-large-2",
    "text-embedding-3-large-1.0",
  ])("accepts %s as the configured model, without a warning", async (m) => {
    const warn = vi.fn();
    const { fn } = answering(m);
    await provider({ warn }, fn).embed("x");
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    "text-embedding-3-small",
    "text-embedding-3-large-preview",
    "text-embedding-3-large2",
    "text-embedding-3-large-2-preview",
    "text-embedding-3-large-",
    "text-embedding-3",
    "",
  ])("warns for %j", async (m) => {
    const warn = vi.fn();
    const { fn } = answering(m);
    await expect(provider({ warn }, fn).embed("x")).resolves.toBeDefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("does not warn under expectedResponseModel; a mismatch there still throws", async () => {
    const warn = vi.fn();
    const { fn } = answering("text-embedding-3-large-2");
    const p = provider(
      { warn, expectedResponseModel: "text-embedding-3-large" },
      fn,
    );
    await expect(p.embed("x")).rejects.toBeInstanceOf(EmbeddingError);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("responseModelMatches", () => {
  it.each([
    ["text-embedding-3-large", "text-embedding-3-large", true],
    ["text-embedding-3-large", "text-embedding-3-large-2", true],
    ["text-embedding-3-large", "text-embedding-3-large-1.0", true],
    ["text-embedding-ada", "text-embedding-ada-002", true],
    ["text-embedding-3-large", "text-embedding-3-large-1.", false],
    ["text-embedding-3-large", "text-embedding-3-large-.1", false],
    ["text-embedding-3-large", "text-embedding-3-large-2024-05-13", false],
    ["text-embedding-3-large", "TEXT-EMBEDDING-3-LARGE", false],
    ["text-embedding-3-large", "text-embedding-3-small", false],
  ])("%s vs %s → %s", (expected, actual, result) => {
    expect(responseModelMatches(expected, actual)).toBe(result);
  });
});
