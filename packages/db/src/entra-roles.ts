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
}

/** The query surface `ensureEntraRoles` needs (a pg Client or Pool). */
export interface SqlRunner {
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>;
}

/** The NOLOGIN role that holds the app's grants; each Entra role is a member. */
export const APP_ROLE = "rag_app";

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
    r.type === "service"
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
      'DATABASE_ENTRA_ROLES must be an array of { name, objectId (GUID), type: "service" }, ' +
        "with role names of letters, digits, '_', '.', '@' or '-'",
    );
  }
  return json.map(({ name, objectId, type }) => ({ name, objectId, type }));
}

const quote = (name: string): string => `"${name}"`;

/**
 * Runs as the Entra administrator after the migrations.
 *
 * `admin` is a connection to the `postgres` database, where Azure's
 * `pgaadauth_create_principal_with_oid(roleName, objectId, objectType, isAdmin,
 * isMfa)` must run; it creates each missing login role (never an admin, no
 * MFA claim). `app` is a connection to the app database, where `rag_app`
 * gets DML on schema `public` (now and for future tables) and each role
 * becomes a member. Re-running is safe.
 */
export async function ensureEntraRoles(
  admin: SqlRunner,
  app: SqlRunner,
  roles: readonly EntraRole[],
): Promise<void> {
  if (roles.length === 0) return;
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
    }
  }
  await app.query(
    `DO $$ BEGIN
       IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${APP_ROLE}') THEN
         CREATE ROLE ${APP_ROLE} NOLOGIN;
       END IF;
     END $$`,
  );
  await app.query(`GRANT USAGE ON SCHEMA public TO ${APP_ROLE}`);
  await app.query(
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${APP_ROLE}`,
  );
  await app.query(
    `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${APP_ROLE}`,
  );
  await app.query(
    `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${APP_ROLE}`,
  );
  await app.query(
    `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${APP_ROLE}`,
  );
  for (const role of roles) {
    await app.query(`GRANT ${APP_ROLE} TO ${quote(role.name)}`);
  }
}
