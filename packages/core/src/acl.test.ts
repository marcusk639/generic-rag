import { describe, expect, it } from "vitest";
import {
  GroupResolutionError,
  groupPrincipal,
  isAclPrincipal,
  tenantPrincipal,
  userPrincipal,
} from "./acl.js";
import { RagError } from "./errors.js";

const OID = "3F2504E0-4F89-11D3-9A0C-0305E82C3301";

describe("ACL principals", () => {
  it("userPrincipal rejects a non-GUID", () => {
    for (const bad of [
      "",
      "alice@contoso.com",
      "3f2504e0-4f89-11d3-9a0c-0305e82c330",
      "3f2504e0-4f89-11d3-9a0c-0305e82c3301 ",
      "{3f2504e0-4f89-11d3-9a0c-0305e82c3301}",
      "c:0t.c|tenant|3f2504e0-4f89-11d3-9a0c-0305e82c3301",
    ]) {
      expect(() => userPrincipal(bad)).toThrow(/GUID/);
    }
    expect(() => groupPrincipal("everyone")).toThrow(/GUID/);
    expect(() => tenantPrincipal("contoso.onmicrosoft.com")).toThrow(/GUID/);
  });

  it("principals are lower-cased", () => {
    const lower = OID.toLowerCase();
    expect(userPrincipal(OID)).toBe(`user:${lower}`);
    expect(groupPrincipal(OID)).toBe(`group:${lower}`);
    expect(tenantPrincipal(OID)).toBe(`tenant:${lower}`);
  });

  it("isAclPrincipal accepts only the three canonical forms", () => {
    expect(isAclPrincipal(userPrincipal(OID))).toBe(true);
    expect(isAclPrincipal(groupPrincipal(OID))).toBe(true);
    expect(isAclPrincipal(tenantPrincipal(OID))).toBe(true);
    for (const bad of [
      `user:${OID}`, // not lower-cased
      `site:${OID.toLowerCase()}`,
      `user:`,
      `user:${OID.toLowerCase()}:x`,
      OID.toLowerCase(),
    ]) {
      expect(isAclPrincipal(bad)).toBe(false);
    }
  });

  it("GroupResolutionError is an Error with its own name", () => {
    const err = new GroupResolutionError("graph unreachable");
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe("GroupResolutionError");
  });

  it("GroupResolutionError is a RagError with code GROUP_RESOLUTION_FAILED", () => {
    const err = new GroupResolutionError("graph unreachable", {
      cause: new Error("x"),
    });
    expect(err).toBeInstanceOf(RagError);
    expect(err.code).toBe("GROUP_RESOLUTION_FAILED");
    expect(err.cause).toBeInstanceOf(Error);
  });
});
