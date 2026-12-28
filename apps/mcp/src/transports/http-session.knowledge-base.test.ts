import { describe, expect, it, vi } from "vitest";
import type { AuthProvider, Principal } from "@rag/core";
import { resolveMcpSession } from "./http.js";

/**
 * An agent's MCP session acting on behalf of a signed-in user: the OIDC
 * on-behalf-of token names the agent (consumer) and the user (subject). The
 * session reads what that user may read, inside the agent's knowledge base.
 */
const OID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const onBehalfOf: Principal = {
  kind: "scoped",
  allowedSourceIds: [],
  subject: OID,
  directoryGrants: true,
  consumerId: "hr-agent",
};
const provider: AuthProvider = { authenticate: async () => onBehalfOf };

describe("resolveMcpSession — knowledge base on behalf of a user", () => {
  it("binds the user's grants inside the agent's knowledge base, aging from the grant read", async () => {
    const accessGrants = vi.fn(async () => ["sp-hr", "drive-hr", "payroll"]);
    const session = await resolveMcpSession(provider, "Bearer obo", {
      accessGrants,
      knowledgeBases: new Map([["hr-agent", ["sp-hr", "drive-hr"]]]),
    });
    expect(accessGrants).toHaveBeenCalledWith(OID);
    expect(session.scope).toEqual({
      enforcedSourceIds: ["sp-hr", "drive-hr"],
      aclPrincipals: [],
    });
    expect(session.consumerId).toBe("hr-agent");
    expect(session.scopeResolvedAt).toEqual(expect.any(Number));
  });
});
