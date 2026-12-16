import { afterEach, describe, expect, it, vi } from "vitest";
import { GET } from "./route";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("GET /api/health", () => {
  it("is ok when DATABASE_SSL is unset or valid", async () => {
    vi.stubEnv("DATABASE_SSL", "no-verify");
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
  });

  // The deployment healthchecks this route. An invalid
  // DATABASE_SSL must fail the healthcheck, so the deploy is rejected and the
  // previous version keeps serving, instead of going green and then failing
  // every signed-in request (getWebDb validates lazily, per request).
  it("returns 503 on an invalid DATABASE_SSL without echoing the value", async () => {
    vi.stubEnv("DATABASE_SSL", "requre");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await GET();
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body).toEqual({ status: "error", reason: "invalid DATABASE_SSL" });
    expect(JSON.stringify(body)).not.toContain("requre");
  });
});
