import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getAuthConfigWithDefaults } from "@microsoft/agents-hosting";
import { createServer } from "./server.js";
import { TEST_APP_ID, TEST_TENANT_ID } from "./test-support.js";

const authConfig = getAuthConfigWithDefaults({
  clientId: TEST_APP_ID,
  tenantId: TEST_TENANT_ID,
});

let server: Server | undefined;

afterEach(async () => {
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  server = undefined;
});

/** A stand-in agent: the route must never reach it without a valid token. */
function fakeAgent() {
  const process = vi.fn(async () => undefined);
  const run = vi.fn(async () => undefined);
  return { agent: { adapter: { process }, run }, process, run };
}

async function listen(agent: ReturnType<typeof fakeAgent>["agent"]) {
  const app = createServer(agent as never, authConfig);
  server = app.listen(0);
  await new Promise<void>((resolve) => server!.once("listening", resolve));
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
}

const activity = JSON.stringify({
  type: "message",
  text: "hi",
  conversation: { id: "c" },
});

describe("createServer", () => {
  it("POST /api/messages without a valid bearer token returns 401", async () => {
    const { agent, process } = fakeAgent();
    const base = await listen(agent);

    const none = await fetch(`${base}/api/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: activity,
    });
    expect(none.status).toBe(401);

    const forged = await fetch(`${base}/api/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer not-a-jwt",
      },
      body: activity,
    });
    expect(forged.status).toBe(401);

    const malformed = await fetch(`${base}/api/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Basic x" },
      body: activity,
    });
    expect(malformed.status).toBe(401);

    expect(process).not.toHaveBeenCalled();
  });

  it("GET /health needs no token", async () => {
    const { agent } = fakeAgent();
    const base = await listen(agent);
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
  });
});
