import { describe, expect, it } from "vitest";
import {
  ensureEntraRoles,
  parseEntraRoles,
  type SqlRunner,
} from "./entra-roles.js";

/** Records every statement; `existing` role names answer the pg_roles probe. */
function fakeRunner(existing: string[] = []) {
  const queries: { text: string; values: unknown[] }[] = [];
  const runner: SqlRunner = {
    async query(text: string, values: unknown[] = []) {
      queries.push({ text, values });
      if (text.includes("FROM pg_roles")) {
        return { rows: existing.includes(String(values[0])) ? [{ x: 1 }] : [] };
      }
      return { rows: [] };
    },
  };
  return { runner, queries };
}

const EDGE = {
  name: "id-rag-prod-edge",
  objectId: "11111111-2222-3333-4444-555555555555",
  type: "service" as const,
};
const OTHER = {
  name: "id-rag-prod-ops",
  objectId: "66666666-7777-8888-9999-000000000000",
  type: "service" as const,
};

describe("ensureEntraRoles", () => {
  it("ensureEntraRoles calls pgaadauth_create_principal_with_oid once per missing role and grants rag_app", async () => {
    const admin = fakeRunner([OTHER.name]);
    const app = fakeRunner();
    await ensureEntraRoles(admin.runner, app.runner, [EDGE, OTHER]);

    const creates = admin.queries.filter((q) =>
      q.text.includes("pgaadauth_create_principal_with_oid"),
    );
    expect(creates).toEqual([
      {
        text: expect.stringContaining(
          "pgaadauth_create_principal_with_oid($1, $2, $3, false, false)",
        ),
        values: [EDGE.name, EDGE.objectId, "service"],
      },
    ]);

    const appSql = app.queries.map((q) => q.text).join("\n");
    expect(appSql).toContain("CREATE ROLE rag_app NOLOGIN");
    expect(appSql).toContain(
      "GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO rag_app",
    );
    expect(appSql).toContain(
      "ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO rag_app",
    );
    expect(appSql).toContain('GRANT rag_app TO "id-rag-prod-edge"');
    expect(appSql).toContain('GRANT rag_app TO "id-rag-prod-ops"');
  });

  it("never interpolates an object id: it travels as a bind parameter", async () => {
    const admin = fakeRunner();
    await ensureEntraRoles(admin.runner, fakeRunner().runner, [EDGE]);
    for (const q of admin.queries) expect(q.text).not.toContain(EDGE.objectId);
  });

  it("does nothing for an empty list", async () => {
    const admin = fakeRunner();
    const app = fakeRunner();
    await ensureEntraRoles(admin.runner, app.runner, []);
    expect(admin.queries).toEqual([]);
    expect(app.queries).toEqual([]);
  });
});

describe("parseEntraRoles", () => {
  it("is empty when unset", () => {
    expect(parseEntraRoles(undefined)).toEqual([]);
  });

  it("parses a valid list", () => {
    expect(parseEntraRoles(JSON.stringify([EDGE]))).toEqual([EDGE]);
  });

  it.each([
    ["not json", "{"],
    ["a missing objectId", '[{"name":"x","type":"service"}]'],
    ["a non-GUID objectId", '[{"name":"x","objectId":"abc","type":"service"}]'],
    [
      "a user type",
      `[{"name":"x","objectId":"${EDGE.objectId}","type":"user"}]`,
    ],
    [
      "a quote in the role name",
      `[{"name":"a\\"b","objectId":"${EDGE.objectId}","type":"service"}]`,
    ],
  ])("refuses %s, naming the variable", (_label, raw) => {
    expect(() => parseEntraRoles(raw)).toThrow(/DATABASE_ENTRA_ROLES/);
  });
});
