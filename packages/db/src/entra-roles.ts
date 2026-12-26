/**
 * A Microsoft Entra principal (a managed identity or service principal) that
 * gets a Postgres login role and the app's DML grants (D-41). Read from
 * DATABASE_ENTRA_ROLES by the migrate entrypoint only.
 */
export interface EntraRole {
  /** The Postgres role name the workload connects as (DATABASE_URL's user). */
  name: string;
  /** The principal's Entra object id. */
  objectId: string;
  type: "service";
  /**
   * Which grant set the login role gets. `edge` (the default, so an omitted
   * value fails safe) is the narrow role web and the Teams bot use; `app` is
   * the broad DML role. The core identity is the Entra admin and needs neither.
   */
  access?: EntraAccess;
}

export type EntraAccess = "edge" | "app";

/** The query surface `ensureEntraRoles` needs (a pg Client or Pool). */
export interface SqlRunner {
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>;
}

/**
 * A runner that can hand out ONE connection for a multi-statement unit: a
 * Pool would spread BEGIN ... COMMIT over different connections.
 */
export interface AppRunner extends SqlRunner {
  withClient<T>(fn: (client: SqlRunner) => Promise<T>): Promise<T>;
}

/** An `AppRunner` over a single already-open connection (a pg Client). */
export function singleConnection(client: SqlRunner): AppRunner {
  return {
    query: (text, values) => client.query(text, values),
    withClient: (fn) => fn(client),
  };
}

/** The NOLOGIN role that holds the app's grants; each Entra role is a member. */
export const APP_ROLE = "rag_app";

/**
 * The NOLOGIN role web and the Teams bot connect through (D-41). It reads only
 * `EDGE_READ_TABLES` and writes only `EDGE_WRITE_TABLES`; a future table gets
 * no edge privilege until it is listed here. Derived from every `@rag/db` call
 * in apps/web and apps/teams-bot; `entra-roles.live.test.ts` runs them as this
 * role.
 */
export const EDGE_ROLE = "rag_edge";

/** Tables the edge apps read (scope resolution, the access admin, the digest page). */
export const EDGE_READ_TABLES = [
  "access_groups",
  "access_group_members",
  "access_group_sources",
  "staff_source_assignments",
  "docs_gap_digest_runs",
  "sensitivity_labels",
  "label_policy_versions",
  "label_policy_allowed_labels",
] as const;

/**
 * Columns of `sources` the edge reads. Not `config` (connector settings,
 * impersonation subjects, credential-like values; `toPublicSource` strips it
 * for the same reason) and not `cursor` (sync state). The edge's queries must
 * name these columns: `SELECT *` on `sources` is denied.
 */
export const EDGE_SOURCES_COLUMNS = [
  "id",
  "kind",
  "name",
  "label_id",
  "label_source",
  "created_at",
] as const;

/**
 * Tables the edge apps write: only the web admin's grant and revoke actions
 * (group membership, direct source assignment). Never document_acl_entries,
 * documents, sources, or an audit table.
 */
export const EDGE_WRITE_TABLES = [
  "access_group_members",
  "staff_source_assignments",
] as const;

/**
 * Role names become quoted identifiers, so they are limited to characters a
 * managed identity name uses; anything else is refused rather than escaped.
 */
const ROLE_NAME = /^[A-Za-z0-9_.@-]{1,63}$/;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isEntraRole(v: unknown): v is EntraRole {
  if (typeof v !== "object" || v === null) return false;
  const r = v as Record<string, unknown>;
  return (
    typeof r.name === "string" &&
    ROLE_NAME.test(r.name) &&
    typeof r.objectId === "string" &&
    GUID.test(r.objectId) &&
    r.type === "service" &&
    (r.access === undefined || r.access === "edge" || r.access === "app")
  );
}

/** Parses DATABASE_ENTRA_ROLES; unset means none. Errors name the variable only. */
export function parseEntraRoles(raw: string | undefined): EntraRole[] {
  if (!raw) return [];
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new Error("DATABASE_ENTRA_ROLES must be a JSON array");
  }
  if (!Array.isArray(json) || !json.every(isEntraRole)) {
    throw new Error(
      'DATABASE_ENTRA_ROLES must be an array of { name, objectId (GUID), type: "service", access?: "edge" | "app" }, ' +
        "with role names of letters, digits, '_', '.', '@' or '-'",
    );
  }
  return json.map(({ name, objectId, type, access }) => ({
    name,
    objectId,
    type,
    ...(access !== undefined ? { access } : {}),
  }));
}

const quote = (name: string): string => `"${name}"`;
const list = (names: readonly string[]): string => names.map(quote).join(", ");

/**
 * Throws when a table in `public` is owned by a role the connected user is not
 * a member of: its migrations would fail on it and its GRANTs would be refused,
 * so a database first migrated by another login (the password role) must not
 * be carried on silently by the Entra administrator.
 */
export async function assertTablesOwnable(db: SqlRunner): Promise<void> {
  const { rows } = await db.query(
    `SELECT c.relname AS "table", r.rolname AS owner, current_user AS "user"
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_roles r ON r.oid = c.relowner
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
        AND NOT pg_has_role(current_user, c.relowner, 'USAGE')
      ORDER BY c.relname`,
  );
  if (rows.length === 0) return;
  const found = rows as { table: string; owner: string; user: string }[];
  const owners = [...new Set(found.map((r) => r.owner))].map(quote).join(", ");
  throw new Error(
    `Tables in schema public (${found.map((r) => r.table).join(", ")}) are owned by ${owners}, ` +
      `not by the migrating role "${found[0]!.user}" or a role it belongs to, so migrations and ` +
      `grants cannot run. Connect as the owner and run REASSIGN OWNED BY ${owners} TO "${found[0]!.user}" ` +
      `(or ALTER TABLE ... OWNER TO), then re-run the migration.`,
  );
}

/**
 * Checks an existing login role against the object id it should map to. Azure
 * keeps the mapping in a `pgaadauth` security label, read through the
 * documented `pgaadauth_list_principals`. A recreated managed identity has a
 * new object id; leaving the old mapping would keep granting the old principal.
 */
async function assertRoleMapsTo(
  admin: SqlRunner,
  role: EntraRole,
): Promise<void> {
  const { rows } = await admin.query(
    "SELECT rolename, objectid FROM pg_catalog.pgaadauth_list_principals(false) WHERE rolename = $1",
    [role.name],
  );
  const row = rows[0] as { rolename: string; objectid: string } | undefined;
  if (!row) {
    throw new Error(
      `Postgres role "${role.name}" exists but is not a Microsoft Entra principal ` +
        `(not listed by pgaadauth_list_principals). Drop it or rename the identity, then re-run.`,
    );
  }
  if (String(row.objectid).toLowerCase() !== role.objectId.toLowerCase()) {
    throw new Error(
      `Postgres role "${role.name}" maps to Entra object id ${row.objectid}, but the identity's ` +
        `object id is ${role.objectId} (the managed identity was recreated). ` +
        `Run DROP ROLE "${role.name}" (after REASSIGN OWNED / DROP OWNED if it owns anything) in the ` +
        `postgres database, then re-run the migration to create it again.`,
    );
  }
}

/**
 * Runs as the Entra administrator after the migrations.
 *
 * `admin` is a connection to the `postgres` database, where Azure's
 * `pgaadauth_create_principal_with_oid(roleName, objectId, objectType, isAdmin,
 * isMfa)` must run; it creates each missing login role (never an admin, no
 * MFA claim) and an existing one is checked against its object id. `app` is a
 * connection to the app database, where `rag_app` (broad DML) and `rag_edge`
 * (the explicit table lists above) are set up and each role becomes a member
 * of the one its `access` names, and of no other. Re-running is safe.
 */
export async function ensureEntraRoles(
  admin: SqlRunner,
  app: AppRunner,
  roles: readonly EntraRole[],
): Promise<void> {
  if (roles.length === 0) return;
  const me = await app.query(`SELECT current_user AS "user"`);
  const migrating = (me.rows[0] as { user?: string } | undefined)?.user;
  const self = roles.find((r) => r.name === migrating);
  if (self) {
    throw new Error(
      `DATABASE_ENTRA_ROLES lists "${self.name}", the migrating role that owns the tables. ` +
        `Remove it: managing it here would reset its own privileges.`,
    );
  }
  await assertTablesOwnable(app);
  for (const role of roles) {
    const exists = await admin.query(
      "SELECT 1 FROM pg_roles WHERE rolname = $1",
      [role.name],
    );
    if (exists.rows.length === 0) {
      await admin.query(
        "SELECT * FROM pg_catalog.pgaadauth_create_principal_with_oid($1, $2, $3, false, false)",
        [role.name, role.objectId, role.type],
      );
    } else {
      await assertRoleMapsTo(admin, role);
    }
  }
  // One transaction on one connection: the edge reset (REVOKE ALL, then the
  // GRANTs) and the membership moves are never visible half-done, so the edge
  // role is never bare while the previous revision still serves traffic.
  await app.withClient(async (c) => {
    await c.query("BEGIN");
    try {
      for (const group of [APP_ROLE, EDGE_ROLE]) {
        await c.query(
          `DO $$ BEGIN
           IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${group}') THEN
             CREATE ROLE ${group} NOLOGIN;
           END IF;
         END $$`,
        );
        await c.query(`GRANT USAGE ON SCHEMA public TO ${group}`);
      }
      await c.query(
        `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${APP_ROLE}`,
      );
      await c.query(
        `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${APP_ROLE}`,
      );
      await c.query(
        `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${APP_ROLE}`,
      );
      await c.query(
        `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${APP_ROLE}`,
      );
      // Edge: reset to nothing, then grant the lists, so a table dropped from a
      // list loses its privilege on the next run. No default privileges: a new
      // table is invisible to the edge until it is listed.
      await c.query(
        `REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${EDGE_ROLE}`,
      );
      await c.query(
        `REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM ${EDGE_ROLE}`,
      );
      await c.query(
        `ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM ${EDGE_ROLE}`,
      );
      await c.query(
        `GRANT SELECT ON ${list(EDGE_READ_TABLES)} TO ${EDGE_ROLE}`,
      );
      await c.query(
        `GRANT SELECT (${EDGE_SOURCES_COLUMNS.join(", ")}) ON sources TO ${EDGE_ROLE}`,
      );
      await c.query(
        `GRANT INSERT, UPDATE ON ${list(EDGE_WRITE_TABLES)} TO ${EDGE_ROLE}`,
      );
      for (const role of roles) {
        const wanted = (role.access ?? "edge") === "app" ? APP_ROLE : EDGE_ROLE;
        const other = wanted === APP_ROLE ? EDGE_ROLE : APP_ROLE;
        if (wanted === EDGE_ROLE) {
          // Only the group role may carry the edge's privileges: drop anything
          // granted straight to the login (by hand, or by an older release).
          await c.query(
            `REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${quote(role.name)}`,
          );
          await c.query(
            `REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM ${quote(role.name)}`,
          );
        }
        await c.query(`REVOKE ${other} FROM ${quote(role.name)}`);
        await c.query(`GRANT ${wanted} TO ${quote(role.name)}`);
      }
      await c.query("COMMIT");
    } catch (err) {
      // A broken connection fails the ROLLBACK too; report the cause.
      await c.query("ROLLBACK").catch(() => undefined);
      throw err;
    }
  });
}
