import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { createDb, type Db } from "./client.js";
import {
  createAccessGroup,
  getAccessGroup,
  grantGroupMembership,
  listAccessGroups,
  revokeGroupMembership,
} from "./access-groups.js";
import {
  grantSourceAccess,
  resolveSharedSourceIdsForUsers,
  resolveSourceIdsForUser,
  revokeSourceAccess,
  listSourceAssignmentHistoryForStaff,
} from "./access-scope.js";
import { listGroupMembershipHistoryForUser } from "./access-groups.js";
import {
  ensureEntraRoles,
  singleConnection,
  type SqlRunner,
} from "./entra-roles.js";
import { applyMigrations } from "./migrate.js";
import {
  createSource,
  listDocsGapDigestRuns,
  listSourceSummaries,
} from "./queries.js";

/**
 * DB-backed: runs the real edge write and read paths (apps/web admin access
 * actions, scope resolution) as the `rag_edge` member and pins that nothing
 * else is writable. The Azure-only pgaadauth functions are faked; the grants
 * are real. Skipped without TEST_DATABASE_URL.
 */
const URL_ = process.env.TEST_DATABASE_URL;
const maybe = URL_ ? describe : describe.skip;

const OID = "11111111-2222-3333-4444-555555555555";

maybe("rag_edge least privilege (live Postgres)", () => {
  const suffix = randomUUID().slice(0, 8);
  const dbName = `edge_roles_${suffix}`;
  const login = `edge_${suffix}`;
  const password = "edge-pw";
  let admin: pg.Client;
  let adminDb: Db;
  let closeAdmin: () => Promise<void>;
  let edge: Db;
  let closeEdge: () => Promise<void>;
  let edgePg: pg.Client;
  let sourceId: string;
  let groupId: string;

  const fakeAdmin: SqlRunner = {
    async query(text: string, values: unknown[] = []) {
      if (text.includes("pgaadauth_list_principals"))
        return { rows: [{ rolename: values[0], objectid: OID }] };
      return admin.query(text, values);
    },
  };
  const edgeUrl = (): string => {
    const u = new URL(URL_!);
    u.pathname = `/${dbName}`;
    u.username = login;
    u.password = password;
    return u.toString();
  };

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: URL_ });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    await admin.query(`CREATE ROLE ${login} LOGIN PASSWORD '${password}'`);
    const u = new URL(URL_!);
    u.pathname = `/${dbName}`;
    await applyMigrations(u.toString());
    ({ db: adminDb, close: closeAdmin } = createDb(u.toString()));
    const appClient = new pg.Client({ connectionString: u.toString() });
    await appClient.connect();
    // A role already in the broad rag_app role (an earlier release) must lose it.
    await appClient.query(
      "DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='rag_app') THEN CREATE ROLE rag_app NOLOGIN; END IF; END $$",
    );
    await appClient.query(`GRANT rag_app TO ${login}`);
    const role = {
      name: login,
      objectId: OID,
      type: "service" as const,
      access: "edge" as const,
    };
    await ensureEntraRoles(fakeAdmin, singleConnection(appClient), [role]);
    // Privileges granted straight to the login (by hand, or by an older
    // release) must not survive the next run.
    await appClient.query(`GRANT SELECT ON documents TO ${login}`);
    await appClient.query(
      `GRANT INSERT, UPDATE ON document_acl_entries TO ${login}`,
    );
    await appClient.query(`GRANT SELECT (config) ON sources TO ${login}`);
    await ensureEntraRoles(fakeAdmin, singleConnection(appClient), [role]); // idempotent
    await appClient.end();

    sourceId = (
      await createSource(adminDb, {
        kind: "sharepoint",
        name: `s-${suffix}`,
        config: {},
      })
    ).id;
    const g = await createAccessGroup(adminDb, {
      name: `g-${suffix}`,
      createdBy: "admin",
    });
    if (g.status !== "ok") throw new Error("group");
    groupId = g.group.id;

    ({ db: edge, close: closeEdge } = createDb(edgeUrl()));
    edgePg = new pg.Client({ connectionString: edgeUrl() });
    await edgePg.connect();
  });

  afterAll(async () => {
    await edgePg?.end();
    await closeEdge?.();
    await closeAdmin?.();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.query(`DROP ROLE IF EXISTS ${login}`);
    await admin.end();
  });

  it("is no longer a member of rag_app", async () => {
    const r = await admin.query(
      `SELECT pg_has_role('${login}', 'rag_app', 'MEMBER') AS app,
              pg_has_role('${login}', 'rag_edge', 'MEMBER') AS edge`,
    );
    expect(r.rows[0]).toEqual({ app: false, edge: true });
  });

  it("runs the web admin write paths and the scope reads", async () => {
    const user = "oid-edge-user";
    await grantGroupMembership(edge, {
      userId: user,
      groupId,
      grantedBy: "admin",
    });
    expect(await getAccessGroup(edge, groupId)).toBeTruthy();
    expect((await listAccessGroups(edge)).length).toBeGreaterThan(0);
    await listGroupMembershipHistoryForUser(edge, user);
    expect(
      await revokeGroupMembership(edge, {
        userId: user,
        groupId,
        revokedBy: "admin",
      }),
    ).toBe(true);
    await grantSourceAccess(edge, { userId: user, sourceId, grantedBy: "a" });
    expect(await resolveSourceIdsForUser(edge, user)).toEqual([sourceId]);
    await resolveSharedSourceIdsForUsers(edge, [user, "other"]);
    await listSourceAssignmentHistoryForStaff(edge, user);
    await revokeSourceAccess(edge, { userId: user, sourceId });
    expect(await resolveSourceIdsForUser(edge, user)).toEqual([]);
    expect((await listSourceSummaries(edge)).length).toBeGreaterThan(0);
    await listDocsGapDigestRuns(edge);
  });

  it.each([
    ["document_acl_entries", "INSERT INTO document_acl_entries DEFAULT VALUES"],
    ["document_acl_entries", "DELETE FROM document_acl_entries"],
    ["documents", "UPDATE documents SET acl_mode = 'source'"],
    ["documents", "DELETE FROM documents"],
    ["sources", "UPDATE sources SET config = '{}'::jsonb"],
    ["sources", "INSERT INTO sources DEFAULT VALUES"],
    ["audit_log", "DELETE FROM audit_log"],
    ["access_groups", "UPDATE access_groups SET name = name"],
    ["access_group_members", "DELETE FROM access_group_members"],
    ["audit_log", "SELECT 1 FROM audit_log"],
    ["documents", "SELECT 1 FROM documents"],
    ["document_acl_entries", "SELECT 1 FROM document_acl_entries"],
    ["sources.config", "SELECT config FROM sources"],
    ["sources.cursor", "SELECT cursor FROM sources"],
    ["sources (SELECT *)", "SELECT * FROM sources"],
    ["sources.updated_at", "SELECT updated_at FROM sources"],
  ])("denies %s: %s", async (_t, statement) => {
    await expect(edgePg.query(statement)).rejects.toMatchObject({
      code: "42501",
    });
  });

  it("gives the edge nothing on a table created later", async () => {
    await admin.query(`SELECT 1`);
    const u = new URL(URL_!);
    u.pathname = `/${dbName}`;
    const owner = new pg.Client({ connectionString: u.toString() });
    await owner.connect();
    await owner.query("CREATE TABLE future_table (id int)");
    await owner.end();
    await expect(
      edgePg.query("SELECT 1 FROM future_table"),
    ).rejects.toMatchObject({ code: "42501" });
  });
});
