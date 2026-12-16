import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectorAuthError, ConnectorTransientError } from "@rag/core";
import { createRetryPolicy } from "../util/retry.js";
import { GraphClient } from "./client.js";

vi.mock("@azure/msal-node", () => ({
  ConfidentialClientApplication: class {
    async acquireTokenByClientCredential() {
      return {
        accessToken: "tok",
        expiresOn: new Date(Date.now() + 3_600_000),
      };
    }
  },
}));

const CREDS = { tenantId: "t", clientId: "c", clientSecret: "s" };
const noWait = () => createRetryPolicy({ sleep: async () => {} });

function client(...responses: Response[]) {
  const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => {
    const next = responses.shift();
    if (!next) throw new Error("no more responses");
    return next;
  });
  const graph = new GraphClient(CREDS, {
    fetch: fetchImpl as unknown as typeof fetch,
    retry: noWait(),
  });
  return { graph, fetchImpl };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("GraphClient retry", () => {
  it("getJson retries a throttled response, then returns the JSON", async () => {
    const { graph, fetchImpl } = client(
      new Response("slow down", {
        status: 429,
        headers: { "retry-after": "1" },
      }),
      Response.json({ value: [1] }),
    );
    await expect(graph.getJson("/sites")).resolves.toEqual({ value: [1] });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const init = fetchImpl.mock.calls[1]?.[1];
    expect(init?.headers).toMatchObject({
      Authorization: "Bearer tok",
      Accept: "application/json",
    });
  });

  it("getBytes retries a 503 and keeps redirect: follow", async () => {
    const { graph, fetchImpl } = client(
      new Response("busy", { status: 503 }),
      new Response("bytes", { headers: { "content-type": "text/plain" } }),
    );
    const out = await graph.getBytes("/drives/d/items/i/content");
    expect(out.bytes.toString()).toBe("bytes");
    expect(fetchImpl.mock.calls[1]?.[1]?.redirect).toBe("follow");
  });

  it("re-reads the token on every attempt", async () => {
    const getToken = vi.spyOn(GraphClient.prototype, "getToken");
    const { graph } = client(
      new Response("slow down", { status: 429 }),
      Response.json({}),
    );
    await graph.getJson("/sites");
    expect(getToken).toHaveBeenCalledTimes(2);
  });

  it("fails transient with the retry-after once retries run out", async () => {
    const throttled = () =>
      new Response("slow down", {
        status: 429,
        headers: { "retry-after": "1" },
      });
    const { graph, fetchImpl } = client(
      throttled(),
      throttled(),
      throttled(),
      throttled(),
    );
    const err = await graph.getJson("/sites").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConnectorTransientError);
    expect((err as Error).message).toContain("retry-after 1s");
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it("does not retry a 401", async () => {
    const { graph, fetchImpl } = client(
      new Response("nope", { status: 401 }),
      Response.json({}),
    );
    await expect(graph.getJson("/sites")).rejects.toBeInstanceOf(
      ConnectorAuthError,
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe("GraphClient.postAction", () => {
  it("POSTs with the bearer token and no body, and returns status + JSON without throwing on 4xx", async () => {
    const { graph, fetchImpl } = client(
      new Response(
        JSON.stringify({ error: { code: "fileDoubleKeyEncrypted" } }),
        {
          status: 423,
          headers: { "content-type": "application/json" },
        },
      ),
    );
    const res = await graph.postAction(
      "/drives/d/items/i/extractSensitivityLabels",
      {
        timeoutMs: 1000,
      },
    );
    expect(res).toEqual({
      status: 423,
      body: { error: { code: "fileDoubleKeyEncrypted" } },
    });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe(
      "https://graph.microsoft.com/v1.0/drives/d/items/i/extractSensitivityLabels",
    );
    expect(init?.method).toBe("POST");
    expect(init?.body).toBeUndefined();
    expect((init?.headers as Record<string, string>).Authorization).toBe(
      "Bearer tok",
    );
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("retries a throttled POST like any other call", async () => {
    const { graph, fetchImpl } = client(
      new Response("slow down", {
        status: 429,
        headers: { "retry-after": "0" },
      }),
      new Response(JSON.stringify({ value: { labels: [] } }), { status: 200 }),
    );
    const res = await graph.postAction("/x", { timeoutMs: 1000 });
    expect(res.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("a non-JSON body comes back as undefined rather than throwing", async () => {
    const { graph } = client(new Response("<html>", { status: 502 }));
    expect(await graph.postAction("/x", { timeoutMs: 1000 })).toEqual({
      status: 502,
      body: undefined,
    });
  });

  it("refuses an off-domain absolute URL, like the GET paths", async () => {
    const { graph } = client();
    await expect(
      graph.postAction("https://evil.example/x", { timeoutMs: 1000 }),
    ).rejects.toBeInstanceOf(ConnectorAuthError);
  });
});
