import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Logger } from "pino";
import { EgressError, EgressPolicy, type Config } from "@rag/core";
import { buildContentScreen } from "./content-screen.js";
import { createHttpScreen } from "./http-screen.js";

/** A stub screening service. `handle` decides each response. */
interface Stub {
  url: string;
  requests: { method: string; path: string; auth?: string; body?: unknown }[];
  close: () => Promise<void>;
}

type Handler = (req: {
  method: string;
  path: string;
  body?: { texts?: string[] };
}) => { status?: number; body?: unknown; raw?: string; delayMs?: number };

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (s) =>
        new Promise<void>((r) => {
          s.closeAllConnections();
          s.close(() => r());
        }),
    ),
  );
});

async function readBody(req: IncomingMessage): Promise<string> {
  let data = "";
  for await (const c of req) data += c;
  return data;
}

async function stub(handle: Handler): Promise<Stub> {
  const requests: Stub["requests"] = [];
  const server = createServer(async (req, res) => {
    const raw = await readBody(req);
    const body = raw ? JSON.parse(raw) : undefined;
    const path = req.url ?? "";
    requests.push({
      method: req.method ?? "",
      path,
      auth: req.headers.authorization,
      body,
    });
    const out = handle({ method: req.method ?? "", path, body });
    if (out.delayMs) await new Promise((r) => setTimeout(r, out.delayMs));
    res.statusCode = out.status ?? 200;
    res.setHeader("content-type", "application/json");
    res.end(out.raw ?? JSON.stringify(out.body ?? {}));
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: async () => {},
  };
}

/** A service that flags the word "Quillfeather" and reports names enabled. */
const NAME = "Quillfeather";
const healthy: Handler = ({ path, body }) => {
  if (path === "/v1/health") return { body: { ok: true, namesEnabled: true } };
  return {
    body: {
      results: (body?.texts ?? []).map((t) => {
        const i = t.indexOf(NAME);
        return {
          hits:
            i < 0
              ? []
              : [
                  {
                    category: "protected-term",
                    locator: `chars:${i}-${i + NAME.length}`,
                  },
                ],
        };
      }),
    },
  };
};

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

const cfgFor = (
  url: string,
  extra: Partial<NonNullable<Config["contentScreen"]>> = {},
): Config["contentScreen"] => ({
  provider: "http",
  url,
  timeoutMs: 2_000,
  ingestMode: "enforce",
  ...extra,
});

/** The stub listens on 127.0.0.1, which every test allow-lists explicitly. */
const ALLOW = new EgressPolicy(["127.0.0.1"]);
const DENY = new EgressPolicy(["screen.example.test"]);
const boot = { egressPolicy: ALLOW };

const categories = (hits: { category: string }[]) =>
  hits.map((h) => h.category).sort();

describe("createHttpScreen — contract v1", () => {
  it("posts {texts} to /v1/screen and maps hits, plus local identifiers", async () => {
    const s = await stub(healthy);
    const { log } = logger();
    const screen = createHttpScreen(
      { url: s.url, timeoutMs: 2_000, egressPolicy: ALLOW },
      log,
    );
    const hits = await screen.screen("Avery Quillfeather, SSN 078-05-1120");
    expect(categories(hits)).toEqual(["protected-term", "ssn"]);
    expect(s.requests).toEqual([
      {
        method: "POST",
        path: "/v1/screen",
        auth: undefined,
        body: { texts: ["Avery Quillfeather, SSN 078-05-1120"] },
      },
    ]);
  });

  it("keeps identifier detection on even when the service finds nothing", async () => {
    const s = await stub(({ body }) => ({
      body: { results: (body?.texts ?? []).map(() => ({ hits: [] })) },
    }));
    const screen = createHttpScreen(
      { url: s.url, timeoutMs: 2_000, egressPolicy: ALLOW },
      logger().log,
    );
    expect(categories(await screen.screen("SSN 078-05-1120"))).toEqual(["ssn"]);
    expect(await screen.screen("nothing here")).toEqual([]);
  });

  it("sends the bearer token and joins a base path", async () => {
    const s = await stub(({ path, body }) =>
      path === "/screening/v1/screen"
        ? { body: { results: (body?.texts ?? []).map(() => ({ hits: [] })) } }
        : { status: 404 },
    );
    const screen = createHttpScreen(
      {
        url: `${s.url}/screening/`,
        token: "tok-123",
        timeoutMs: 2_000,
        egressPolicy: ALLOW,
      },
      logger().log,
    );
    expect(await screen.screen("clean")).toEqual([]);
    expect(s.requests[0]!.auth).toBe("Bearer tok-123");
  });

  it("batches many texts and returns one result per text, in order", async () => {
    const s = await stub(healthy);
    const screen = createHttpScreen(
      { url: s.url, timeoutMs: 2_000, batchSize: 2, egressPolicy: ALLOW },
      logger().log,
    );
    const texts = ["a", "Quillfeather b", "c", "d", "Quillfeather e"];
    const out = await screen.screenMany!(texts);
    expect(out.map((h) => h.length)).toEqual([0, 1, 0, 0, 1]);
    expect(
      s.requests.map((r) => (r.body as { texts: string[] }).texts),
    ).toEqual([["a", "Quillfeather b"], ["c", "d"], ["Quillfeather e"]]);
  });

  it("maps an unknown category to protected-term, never to clean", async () => {
    const s = await stub(({ body }) => ({
      body: {
        results: (body?.texts ?? []).map(() => ({
          hits: [{ category: "customer-id", locator: "chars:0-3" }],
        })),
      },
    }));
    const screen = createHttpScreen(
      { url: s.url, timeoutMs: 2_000, egressPolicy: ALLOW },
      logger().log,
    );
    expect(categories(await screen.screen("abc"))).toEqual(["protected-term"]);
  });
});

describe("createHttpScreen — fails closed", () => {
  const FAILED = [{ category: "screen-failed", locator: "provider:http" }];

  it.each<[string, Handler]>([
    ["a non-2xx status", () => ({ status: 503, body: { error: "down" } })],
    ["a 3xx redirect", () => ({ status: 302, body: {} })],
    ["a non-JSON body", () => ({ raw: "<html>oops</html>" })],
    ["a body without results", () => ({ body: { hits: [] } })],
    [
      "a result count mismatch",
      () => ({ body: { results: [{ hits: [] }, { hits: [] }] } }),
    ],
    [
      "a hit without a locator",
      () => ({
        body: { results: [{ hits: [{ category: "protected-term" }] }] },
      }),
    ],
    [
      "a locator carrying text",
      () => ({
        body: {
          results: [
            {
              hits: [
                { category: "protected-term", locator: "Avery Quillfeather" },
              ],
            },
          ],
        },
      }),
    ],
    ["a timeout", () => ({ delayMs: 500, body: { results: [{ hits: [] }] } })],
  ])("treats %s as a hit", async (_label, handler) => {
    const s = await stub(handler);
    const { log, lines } = logger();
    const screen = createHttpScreen(
      { url: s.url, timeoutMs: 100, egressPolicy: ALLOW },
      log,
    );
    expect(await screen.screen("clean text")).toEqual(FAILED);
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ marker: "content_screen.http_failed" }),
      expect.any(String),
    );
    expect(JSON.stringify(lines)).not.toContain("clean text");
  });

  it("treats an unreachable service as a hit, and keeps identifier hits", async () => {
    const screen = createHttpScreen(
      { url: "http://127.0.0.1:9", timeoutMs: 500, egressPolicy: ALLOW },
      logger().log,
    );
    expect(categories(await screen.screen("SSN 078-05-1120"))).toEqual([
      "screen-failed",
      "ssn",
    ]);
  });

  it("fails only the batch that failed", async () => {
    let n = 0;
    const s = await stub(({ body }) =>
      n++ === 1
        ? { status: 500 }
        : { body: { results: (body?.texts ?? []).map(() => ({ hits: [] })) } },
    );
    const screen = createHttpScreen(
      { url: s.url, timeoutMs: 2_000, batchSize: 1, egressPolicy: ALLOW },
      logger().log,
    );
    const out = await screen.screenMany!(["a", "b", "c"]);
    expect(out).toEqual([[], FAILED, []]);
  });

  it("refuses a token over plain http to a non-loopback host", () => {
    expect(() =>
      createHttpScreen(
        {
          url: "http://screen.internal:8080",
          token: "t",
          timeoutMs: 1_000,
          egressPolicy: ALLOW,
        },
        logger().log,
      ),
    ).toThrow(/only sent over https/);
  });
});

describe("buildContentScreen — http", () => {
  it("checks /v1/health at startup and reports namesEnabled", async () => {
    const s = await stub(healthy);
    const { log } = logger();
    const screen = await buildContentScreen(
      cfgFor(s.url, { token: "t" }),
      log,
      boot,
    );
    expect(screen.namesEnabled).toBe(true);
    expect(s.requests[0]).toMatchObject({
      method: "GET",
      path: "/v1/health",
      auth: "Bearer t",
    });
    expect(log.info).toHaveBeenCalledWith(
      expect.objectContaining({
        marker: "content_screen.loaded",
        provider: "http",
        namesEnabled: true,
      }),
      expect.any(String),
    );
  });

  it.each<[string, Handler]>([
    ["a non-2xx health check", () => ({ status: 500 })],
    ["ok: false", () => ({ body: { ok: false, namesEnabled: true } })],
    ["a malformed health body", () => ({ body: { ok: true } })],
  ])("stops startup on %s", async (_label, handler) => {
    const s = await stub(handler);
    await expect(
      buildContentScreen(cfgFor(s.url), logger().log, boot),
    ).rejects.toThrow(/health check failed/);
  });

  it("stops startup on an unreachable service", async () => {
    await expect(
      buildContentScreen(
        cfgFor("http://127.0.0.1:9", { timeoutMs: 500 }),
        logger().log,
        boot,
      ),
    ).rejects.toThrow(/health check failed/);
  });

  it("stops startup when the service is healthy but screening fails", async () => {
    const s = await stub(({ path }) =>
      path === "/v1/health"
        ? { body: { ok: true, namesEnabled: true } }
        : { status: 500 },
    );
    await expect(
      buildContentScreen(cfgFor(s.url), logger().log, boot),
    ).rejects.toThrow(/startup self-test/);
  });

  it("warns when the service has names disabled, and refuses that under strict mode", async () => {
    const off: Handler = (req) =>
      req.path === "/v1/health"
        ? { body: { ok: true, namesEnabled: false } }
        : healthy(req);
    const s = await stub(off);
    const { log } = logger();
    const screen = await buildContentScreen(cfgFor(s.url), log, boot);
    expect(screen.namesEnabled).toBe(false);
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ marker: "content_screen.names_disabled" }),
      expect.any(String),
    );
    await expect(
      buildContentScreen(cfgFor(s.url), logger().log, {
        ...boot,
        complianceMode: "strict",
      }),
    ).rejects.toThrow(/strict/);
  });

  it("refuses a token over plain http to a non-loopback host (hand-built config)", async () => {
    await expect(
      buildContentScreen(
        cfgFor("http://screen.internal:8080", { token: "t" }),
        logger().log,
        boot,
      ),
    ).rejects.toThrow(/only sent over https/);
  });
});

describe("http screen — egress allow-list", () => {
  it("refuses a SCREEN_URL host outside EGRESS_ALLOWED_HOSTS at construction, sending nothing", async () => {
    const s = await stub(healthy);
    expect(() =>
      createHttpScreen(
        { url: s.url, timeoutMs: 2_000, egressPolicy: DENY },
        logger().log,
      ),
    ).toThrow(EgressError);
    expect(s.requests).toEqual([]);
  });

  it("stops boot on a host outside the allow-list before the health check", async () => {
    const s = await stub(healthy);
    await expect(
      buildContentScreen(cfgFor(s.url), logger().log, { egressPolicy: DENY }),
    ).rejects.toThrow(EgressError);
    expect(s.requests).toEqual([]);
  });

  it("defaults to EGRESS_ALLOWED_HOSTS from the environment (deny-all when unset)", async () => {
    const s = await stub(healthy);
    vi.stubEnv("EGRESS_ALLOWED_HOSTS", "");
    try {
      expect(() =>
        createHttpScreen({ url: s.url, timeoutMs: 2_000 }, logger().log),
      ).toThrow(EgressError);
      await expect(
        buildContentScreen(cfgFor(s.url), logger().log),
      ).rejects.toThrow(EgressError);
      vi.stubEnv("EGRESS_ALLOWED_HOSTS", "127.0.0.1");
      const screen = createHttpScreen(
        { url: s.url, timeoutMs: 2_000 },
        logger().log,
      );
      expect(await screen.screen("clean")).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(s.requests.map((r) => r.path)).toEqual(["/v1/screen"]);
  });

  it("does not exempt loopback hosts: a self-hosted service must be listed", () => {
    expect(() =>
      createHttpScreen(
        { url: "http://localhost:8080", timeoutMs: 1_000, egressPolicy: DENY },
        logger().log,
      ),
    ).toThrow(EgressError);
  });

  it("checks the allow-list again before every request; a refusal fails closed", async () => {
    const s = await stub(healthy);
    let calls = 0;
    const policy = {
      assertAllowed: (url: string) => {
        // Allowed at construction only.
        if (calls++ > 0) throw new EgressError(new URL(url).hostname);
      },
    } as unknown as EgressPolicy;
    const screen = createHttpScreen(
      { url: s.url, timeoutMs: 2_000, egressPolicy: policy },
      logger().log,
    );
    expect(await screen.screen("clean")).toEqual([
      { category: "screen-failed", locator: "provider:http" },
    ]);
    await expect(screen.health()).rejects.toThrow(/egress/i);
    expect(s.requests).toEqual([]);
  });

  it("works for an allow-listed host", async () => {
    const s = await stub(healthy);
    const screen = await buildContentScreen(cfgFor(s.url), logger().log, boot);
    expect(screen.namesEnabled).toBe(true);
    expect(s.requests.length).toBeGreaterThan(0);
  });
});
