import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/admin-check", () => ({ isAdmin: vi.fn() }));
vi.mock("@/lib/graph-client", () => ({ resolveOidByEmail: vi.fn() }));
vi.mock("@/lib/db", () => ({ getWebDb: vi.fn(() => "fake-db") }));
vi.mock("@rag/db", async () => {
  const actual = await vi.importActual<typeof import("@rag/db")>("@rag/db");
  return {
    ...actual,
    getAccessGroup: vi.fn(),
    grantGroupMembership: vi.fn(),
    revokeGroupMembership: vi.fn(),
    grantSourceAccess: vi.fn(),
    revokeSourceAccess: vi.fn(),
  };
});

import { auth } from "@/lib/auth";
import { isAdmin } from "@/lib/admin-check";
import { resolveOidByEmail } from "@/lib/graph-client";
import {
  getAccessGroup,
  grantGroupMembership,
  revokeGroupMembership,
  grantSourceAccess,
  revokeSourceAccess,
} from "@rag/db";
import {
  grantAccessAction,
  revokeAccessAction,
  grantSourceAccessAction,
  revokeSourceAccessAction,
} from "./actions";

beforeEach(() => {
  // Reset mock call history between tests — without this, `grantGroupMembership`
  // and `revokeGroupMembership` call counts leak across tests within this file
  // (vitest doesn't clear mocks between tests by default; see the convention
  // established in graph-client.test.ts's `fetchMock.mockReset()`).
  vi.clearAllMocks();
  vi.mocked(auth).mockResolvedValue({
    oid: "admin-oid-1",
    groups: [],
    hasGroupsOverage: false,
    user: {},
    expires: "",
  } as never);
  vi.mocked(isAdmin).mockResolvedValue(true);
  vi.mocked(getAccessGroup).mockResolvedValue({
    id: "group-1",
    name: "Finance",
  } as never);
});

function fd(entries: Record<string, string>): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries(entries)) f.set(k, v);
  return f;
}

describe("grantAccessAction", () => {
  it("resolves the target email to an oid and adds them to the group", async () => {
    vi.mocked(resolveOidByEmail).mockResolvedValue("target-oid-1");
    const result = await grantAccessAction(
      fd({ email: "jane@example.com", groupId: "group-1" }),
    );
    expect(grantGroupMembership).toHaveBeenCalledWith("fake-db", {
      userId: "target-oid-1",
      groupId: "group-1",
      grantedBy: "admin-oid-1",
    });
    expect(result).toEqual({ ok: true });
  });

  it("returns an error when the email doesn't resolve to a known user", async () => {
    vi.mocked(resolveOidByEmail).mockResolvedValue(null);
    const result = await grantAccessAction(
      fd({ email: "nobody@example.com", groupId: "group-1" }),
    );
    expect(result).toEqual({
      ok: false,
      error: "No Entra ID user found for nobody@example.com",
    });
    expect(grantGroupMembership).not.toHaveBeenCalled();
  });

  it("returns an error for a group that does not exist, without writing", async () => {
    vi.mocked(resolveOidByEmail).mockResolvedValue("target-oid-1");
    vi.mocked(getAccessGroup).mockResolvedValue(null);
    const result = await grantAccessAction(
      fd({ email: "jane@example.com", groupId: "no-such-group" }),
    );
    expect(result).toEqual({ ok: false, error: "Unknown access group." });
    expect(grantGroupMembership).not.toHaveBeenCalled();
  });

  it("rejects when the caller is not an admin (defense in depth beyond page-level gating)", async () => {
    vi.mocked(isAdmin).mockResolvedValue(false);
    const result = await grantAccessAction(
      fd({ email: "jane@example.com", groupId: "group-1" }),
    );
    expect(result).toEqual({ ok: false, error: "Forbidden" });
    expect(grantGroupMembership).not.toHaveBeenCalled();
  });
});

describe("revokeAccessAction", () => {
  it("resolves the target email and revokes the membership, attributed to the admin", async () => {
    vi.mocked(resolveOidByEmail).mockResolvedValue("target-oid-1");
    vi.mocked(revokeGroupMembership).mockResolvedValue(true);
    const result = await revokeAccessAction(
      fd({ email: "jane@example.com", groupId: "group-1" }),
    );
    expect(revokeGroupMembership).toHaveBeenCalledWith("fake-db", {
      userId: "target-oid-1",
      groupId: "group-1",
      revokedBy: "admin-oid-1",
    });
    expect(result).toEqual({ ok: true });
  });

  it("reports when there was no active membership to revoke", async () => {
    vi.mocked(resolveOidByEmail).mockResolvedValue("target-oid-1");
    vi.mocked(revokeGroupMembership).mockResolvedValue(false);
    const result = await revokeAccessAction(
      fd({ email: "jane@example.com", groupId: "group-1" }),
    );
    expect(result).toEqual({
      ok: false,
      error: "jane@example.com has no active membership in that group.",
    });
  });
});

describe("grantSourceAccessAction", () => {
  it("resolves the target email to an oid and grants direct source access", async () => {
    vi.mocked(resolveOidByEmail).mockResolvedValue("target-oid-1");
    const result = await grantSourceAccessAction(
      fd({ email: "jane@example.com", sourceId: "source-1" }),
    );
    expect(grantSourceAccess).toHaveBeenCalledWith("fake-db", {
      userId: "target-oid-1",
      sourceId: "source-1",
      grantedBy: "admin-oid-1",
    });
    expect(result).toEqual({ ok: true });
  });

  it("returns an error when the email doesn't resolve to a known user", async () => {
    vi.mocked(resolveOidByEmail).mockResolvedValue(null);
    const result = await grantSourceAccessAction(
      fd({ email: "nobody@example.com", sourceId: "source-1" }),
    );
    expect(result).toEqual({
      ok: false,
      error: "No Entra ID user found for nobody@example.com",
    });
    expect(grantSourceAccess).not.toHaveBeenCalled();
  });

  it("rejects when the caller is not an admin (defense in depth beyond page-level gating)", async () => {
    vi.mocked(isAdmin).mockResolvedValue(false);
    const result = await grantSourceAccessAction(
      fd({ email: "jane@example.com", sourceId: "source-1" }),
    );
    expect(result).toEqual({ ok: false, error: "Forbidden" });
    expect(grantSourceAccess).not.toHaveBeenCalled();
  });
});

describe("revokeSourceAccessAction", () => {
  it("resolves the target email and revokes direct source access", async () => {
    vi.mocked(resolveOidByEmail).mockResolvedValue("target-oid-1");
    const result = await revokeSourceAccessAction(
      fd({ email: "jane@example.com", sourceId: "source-1" }),
    );
    expect(revokeSourceAccess).toHaveBeenCalledWith("fake-db", {
      userId: "target-oid-1",
      sourceId: "source-1",
    });
    expect(result).toEqual({ ok: true });
  });
});
