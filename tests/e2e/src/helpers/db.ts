import { sql } from "drizzle-orm";
import type { LabelSource } from "@rag/core";
import {
  appendPolicyVersion,
  createAccessGroup,
  createDb,
  createLabel,
  createSource,
  getCurrentPolicy,
  grantGroupSource,
  listLabels,
  type Db,
} from "@rag/db";
import { env } from "../env.js";

/**
 * Open a Drizzle handle against the E2E database. Caller MUST `close()` it.
 */
export function openTestDb(): { db: Db; close: () => Promise<void> } {
  const { db, close } = createDb(env.databaseUrl, { max: 5 });
  return { db, close };
}

const LOCAL_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "[::1]",
  "::1",
  "postgres",
]);

/**
 * Refuse to run destructive test setup against anything but a local database.
 *
 * `truncateAll` wipes documents, chunks, and sources, and the harness takes its
 * target from `DATABASE_URL` — the same variable production uses. One
 * `pnpm eval:real` in a shell with a production URL exported would erase the
 * index. Local hosts (and `postgres`, the docker-compose service name) pass;
 * anything else needs `E2E_ALLOW_REMOTE_TRUNCATE=1`. The refusal names the host
 * but never echoes the URL, which carries the password.
 */
export function assertDestructiveTestTarget(
  databaseUrl: string,
  environment: NodeJS.ProcessEnv = process.env,
): void {
  let host: string;
  try {
    // `postgres:` is not a special URL scheme, so the host is opaque: no
    // lowercasing. An empty host is the unix-socket form
    // (postgresql:///db?host=/var/run/postgresql), which is local.
    host = new URL(databaseUrl).hostname.toLowerCase();
  } catch {
    throw new Error(
      "[e2e] refusing to truncate: the test DATABASE_URL could not be parsed",
    );
  }
  if (host === "" || LOCAL_HOSTS.has(host)) return;
  if (environment.E2E_ALLOW_REMOTE_TRUNCATE === "1") return;
  throw new Error(
    `[e2e] refusing to truncate tables on non-local database host "${host}". ` +
      "Point E2E_DATABASE_URL at a local test database, or set " +
      "E2E_ALLOW_REMOTE_TRUNCATE=1 if this remote database is disposable.",
  );
}

/**
 * Truncate every application table. Called by each spec's beforeEach so specs
 * don't leak ingested data into each other.
 *
 * Order matters because of FKs: chunks → documents → ingestion_jobs → sources.
 * `RESTART IDENTITY CASCADE` makes UUID PKs noisy-but-safe; we use it so we
 * don't have to enumerate dependents.
 */
export async function truncateAll(db: Db): Promise<void> {
  assertDestructiveTestTarget(env.databaseUrl);
  await db.execute(sql`
    TRUNCATE TABLE chunks, documents, ingestion_jobs, sources, consumer_prompts,
      access_groups, label_policy_allowed_labels, label_policy_versions,
      sensitivity_labels
    RESTART IDENTITY CASCADE
  `);
}

/** Name of the label every spec's sources get unless they say otherwise. */
export const TEST_LABEL_NAME = "e2e-open";

/**
 * The label the suite's synthetic, public fixtures carry: allowed, and
 * exposing source URLs (the old class A). Created on first use after a
 * truncate, and added to the current policy if that does not allow it,
 * because a fresh database indexes and serves NOTHING until labels are
 * configured.
 */
export async function ensureTestLabel(db: Db): Promise<string> {
  const existing = (await listLabels(db)).find(
    (l) => l.name === TEST_LABEL_NAME,
  );
  const id =
    existing?.id ??
    (await (async () => {
      const r = await createLabel(db, {
        name: TEST_LABEL_NAME,
        rank: 0,
        externalId: null,
        exposeSourceUrl: true,
        description: "e2e fixtures",
        createdBy: "e2e-admin",
      });
      if (r.status !== "ok") throw new Error("could not create test label");
      return r.label.id;
    })());
  // Specs that do not truncate share whatever policy an earlier spec left,
  // so make sure the CURRENT policy allows the test label, not merely that a
  // policy exists. Escalation labels are kept as they are.
  const current = await getCurrentPolicy(db);
  if (!current?.allowedLabelIds.includes(id)) {
    await appendPolicyVersion(db, {
      allowedLabelIds: [...(current?.allowedLabelIds ?? []), id],
      identifierEscalationLabelId: current?.identifierEscalationLabelId ?? null,
      termEscalationLabelId: current?.termEscalationLabelId ?? null,
      actor: "e2e-admin",
      reason: "e2e default",
    });
  }
  return id;
}

/**
 * Create a `custom` source row so the foreign-key on documents.source_id is
 * satisfied when the FakeConnector ingests. Returns the source id. The source
 * is declared with the suite's test label unless `label` says otherwise
 * (`labelId: null` creates an unlabelled source).
 */
export async function createCustomSource(
  db: Db,
  name: string,
  config: Record<string, unknown> = {},
  label?: { labelId?: string | null; labelSource?: LabelSource },
): Promise<string> {
  const labelId =
    label?.labelId !== undefined ? label.labelId : await ensureTestLabel(db);
  const row = await createSource(db, {
    kind: "custom",
    name,
    config,
    labelId,
    labelSource: label?.labelSource ?? "declared",
  });
  return row.id;
}

/**
 * Create an access group for a spec. `truncateAll` truncates `access_groups`
 * with CASCADE, which also clears its members and source grants.
 */
export async function createTestGroup(db: Db, name: string): Promise<string> {
  const result = await createAccessGroup(db, { name, createdBy: "e2e-admin" });
  if (result.status !== "ok") throw new Error(`group ${name} already exists`);
  return result.group.id;
}

/**
 * Grant a group access to a source, so `resolveSourceIdsForUser` resolves it
 * for the group's active members.
 */
export async function assignSourceToGroup(
  db: Db,
  sourceId: string,
  groupId: string,
): Promise<void> {
  await grantGroupSource(db, { groupId, sourceId, grantedBy: "e2e-admin" });
}

export async function countChunks(db: Db): Promise<number> {
  const res = await db.execute<{ n: string }>(
    sql`SELECT COUNT(*)::text AS n FROM chunks`,
  );
  return Number(res.rows[0]?.n ?? "0");
}

export async function countDocuments(db: Db): Promise<number> {
  const res = await db.execute<{ n: string }>(
    sql`SELECT COUNT(*)::text AS n FROM documents`,
  );
  return Number(res.rows[0]?.n ?? "0");
}

/**
 * Read all chunks for a given external document id, ordered by ordinal. Used
 * by specs that want to assert on exact chunk content / ordering.
 */
export async function getChunksForExternalId(
  db: Db,
  sourceId: string,
  externalId: string,
): Promise<
  Array<{
    id: string;
    text: string;
    ordinal: number;
    hash: string;
    headingPath: string[];
    tokenCount: number;
  }>
> {
  const res = await db.execute<{
    id: string;
    text: string;
    ordinal: number;
    hash: string;
    heading_path: string[];
    token_count: number;
  }>(sql`
    SELECT c.id, c.text, c.ordinal, c.hash, c.heading_path, c.token_count
    FROM chunks c
    JOIN documents d ON d.id = c.document_id
    WHERE d.source_id = ${sourceId} AND d.external_id = ${externalId}
    ORDER BY c.ordinal
  `);
  return res.rows.map((r) => ({
    id: r.id,
    text: r.text,
    ordinal: r.ordinal,
    hash: r.hash,
    headingPath: r.heading_path ?? [],
    tokenCount: r.token_count,
  }));
}
