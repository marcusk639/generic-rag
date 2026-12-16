import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/scope-token", () => ({ getScopeAssertionToken: vi.fn() }));
vi.mock("@/lib/rag-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/rag-api")>()),
  getRagApiConfig: () => ({ url: "http://rag-api.test" }),
  resolveRequestBearerToken: async () => ({ token: "scope-token" }),
}));

import { POST } from "./route";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("POST /api/chat", () => {
  // Without the header, web questions are recorded as `api` in the audit log.
  it("tells the API that the question came from the web channel", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response("event: done\ndata: {}\n\n", {
          headers: { "Content-Type": "text/event-stream" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const res = await POST(
      new Request("http://web.test/api/chat", {
        method: "POST",
        body: JSON.stringify({ question: "q" }),
      }),
    );

    expect(res.status).toBe(200);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe("http://rag-api.test/ask/stream");
    expect(init.headers).toMatchObject({
      Authorization: "Bearer scope-token",
      "X-RAG-Channel": "web",
    });
  });
});
