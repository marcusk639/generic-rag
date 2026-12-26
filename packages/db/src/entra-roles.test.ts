import { describe, expect, it } from "vitest";
import {
  ensureEntraRoles,
  parseEntraRoles,
  type SqlRunner,
} from "./entra-roles.js";

/** Records every statement; `existing` role names answer the pg_roles probe. */
function fakeRunner(
  existing: string[] = [],
  principals: Record<string, string> = {},
  tableRows: unknown[] = [],
  failOn?: string,
  currentUser = "id-rag-prod-core",
) {
  const queries: { text: string; values: unknown[] }[] = [];
  const runner = {
    async withClient<T>(fn: (c: SqlRunner) => Promise<T>): Promise<T> {
      return fn(runner);
    },
    async query(text: string, values: unknown[] = []) {
      queries.push({ text, values });
      if (failOn && text.includes(failOn)) throw new Error("boom");
      if (text.includes("SELECT current_user")) {
        return { rows: [{ user: currentUser }] };
      }
      if (text.includes("pgaadauth_list_principals")) {
        const id = principals[String(values[0])];
        return {
          rows: id ? [{ rolename: values[0], objectid: id }] : [],
        };
      }
      if (text.includes("FROM pg_class")) return { rows: tableRows };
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
    const admin = fakeRunner([OTHER.name], { [OTHER.name]: OTHER.objectId });
    const app = fakeRunner();
    await ensureEntraRoles(admin.runner, app.runner, [
      EDGE,
      { ...OTHER, access: "app" },
    ]);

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
    expect(appSql).toContain("CREATE ROLE rag_edge NOLOGIN");
    expect(appSql).toContain(
      "GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO rag_app",
    );
    expect(appSql).toContain(
      "ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO rag_app",
    );
    // The edge role never gets table-wide or default privileges.
    expect(appSql).not.toMatch(/ON ALL TABLES IN SCHEMA public TO rag_edge/);
    expect(appSql).not.toMatch(/^ALTER DEFAULT PRIVILEGES.* GRANT .*rag_edge/m);
    expect(appSql).toContain(
      'GRANT INSERT, UPDATE ON "access_group_members", "staff_source_assignments" TO rag_edge',
    );
    expect(appSql).toContain('GRANT rag_edge TO "id-rag-prod-edge"');
    expect(appSql).toContain('REVOKE rag_app FROM "id-rag-prod-edge"');
    expect(appSql).toContain('GRANT rag_app TO "id-rag-prod-ops"');
    expect(appSql).toContain('REVOKE rag_edge FROM "id-rag-prod-ops"');
  });

  it("applies every app-database grant in one transaction, so the edge role is never left bare", async () => {
    const app = fakeRunner();
    await ensureEntraRoles(fakeRunner().runner, app.runner, [EDGE]);
    const all = app.queries.map((q) => q.text.trim());
    // The read-only ownership check precedes the transaction.
    const texts = all.slice(all.indexOf("BEGIN"));
    expect(texts[0]).toBe("BEGIN");
    expect(texts.at(-1)).toBe("COMMIT");
    expect(texts.filter((t) => t === "BEGIN" || t === "COMMIT")).toHaveLength(
      2,
    );
    const revoke = texts.findIndex((t) =>
      t.startsWith("REVOKE ALL ON ALL TABLES"),
    );
    expect(revoke).toBeGreaterThan(0);
    expect(revoke).toBeLessThan(texts.length - 1);
  });

  it("resets privileges granted straight to an edge login, inside the transaction, but not to an app login", async () => {
    const app = fakeRunner();
    await ensureEntraRoles(
      fakeRunner([OTHER.name], { [OTHER.name]: OTHER.objectId }).runner,
      app.runner,
      [EDGE, { ...OTHER, access: "app" }],
    );
    const texts = app.queries.map((q) => q.text.trim());
    const begin = texts.indexOf("BEGIN");
    const commit = texts.lastIndexOf("COMMIT");
    for (const kind of ["TABLES", "SEQUENCES"]) {
      const i = texts.indexOf(
        `REVOKE ALL ON ALL ${kind} IN SCHEMA public FROM "id-rag-prod-edge"`,
      );
      expect(i).toBeGreaterThan(begin);
      expect(i).toBeLessThan(commit);
    }
    expect(
      texts.filter((t) =>
        t.includes('ALL TABLES IN SCHEMA public FROM "id-rag-prod-ops"'),
      ),
    ).toEqual([]);
  });

  it("rolls back, never commits, when a statement fails mid-sequence", async () => {
    const app = fakeRunner([], {}, [], "GRANT SELECT ON");
    await expect(
      ensureEntraRoles(fakeRunner().runner, app.runner, [EDGE]),
    ).rejects.toThrow("boom");
    const texts = app.queries.map((q) => q.text.trim());
    expect(texts).toContain("ROLLBACK");
    expect(texts).not.toContain("COMMIT");
  });

  it("rethrows the original error when ROLLBACK itself fails", async () => {
    const app = fakeRunner([], {}, [], "GRANT SELECT ON");
    const inner = app.runner.query.bind(app.runner);
    app.runner.query = async (text: string, values: unknown[] = []) => {
      if (text.trim() === "ROLLBACK") throw new Error("connection lost");
      return inner(text, values);
    };
    await expect(
      ensureEntraRoles(fakeRunner().runner, app.runner, [EDGE]),
    ).rejects.toThrow("boom");
  });

  it("refuses to manage the migrating role itself", async () => {
    // The migrating identity owns the tables; as an edge role it would revoke
    // its own privileges.
    const app = fakeRunner([], {}, [], undefined, EDGE.name);
    await expect(
      ensureEntraRoles(fakeRunner().runner, app.runner, [EDGE]),
    ).rejects.toThrow(/id-rag-prod-edge.*migrating role/s);
    expect(app.queries.some((q) => q.text.includes("REVOKE"))).toBe(false);
  });

  it("fails loudly when an existing role maps to a different object id", async () => {
    const admin = fakeRunner([EDGE.name], {
      [EDGE.name]: "aaaaaaaa-0000-0000-0000-000000000000",
    });
    await expect(
      ensureEntraRoles(admin.runner, fakeRunner().runner, [EDGE]),
    ).rejects.toThrow(/id-rag-prod-edge.*aaaaaaaa.*recreated/s);
  });

  it("fails loudly when an existing role is not an Entra principal", async () => {
    const admin = fakeRunner([EDGE.name]);
    await expect(
      ensureEntraRoles(admin.runner, fakeRunner().runner, [EDGE]),
    ).rejects.toThrow(/not a Microsoft Entra principal/);
  });

  it("refuses to grant when tables are owned by another login", async () => {
    const app = fakeRunner([], {}, [
      { table: "documents", owner: "rag", user: "id-rag-prod-core" },
    ]);
    await expect(
      ensureEntraRoles(fakeRunner().runner, app.runner, [EDGE]),
    ).rejects.toThrow(/documents.*owned by "rag".*REASSIGN OWNED/s);
    expect(app.queries.some((q) => q.text.startsWith("GRANT"))).toBe(false);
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
