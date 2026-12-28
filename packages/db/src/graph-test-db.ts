import { randomUUID } from "node:crypto";
import pg from "pg";
import { createDb, type Db } from "./client.js";
import { upsertDocument } from "./document-upsert.js";
import { appendPolicyVersion, createLabel } from "./labels.js";
import { applyMigrations } from "./migrate.js";
import { createSource } from "./queries.js";

/**
 * Test support for the graph live tests: a database of their own, migrated,
 * with one label the current policy allows (an unlabelled document is never
 * served). Not exported from the package.
 */
export interface GraphTestDb {
  db: Db;
  url: string;
  labelId: string;
  addSource(name: string): Promise<string>;
  addDocument(sourceId: string, externalId: string): Promise<string>;
  drop(): Promise<void>;
}

export async function createGraphTestDb(
  baseUrl: string,
  prefix: string,
): Promise<GraphTestDb> {
  const dbName = `${prefix}_${randomUUID().slice(0, 8)}`;
  const admin = new pg.Client({ connectionString: baseUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName}`);
  const u = new URL(baseUrl);
  u.pathname = `/${dbName}`;
  const url = u.toString();
  await applyMigrations(url);
  const { db, close } = createDb(url);

  const created = await createLabel(db, {
    name: "Open",
    rank: 0,
    externalId: null,
    exposeSourceUrl: false,
    description: null,
    createdBy: "tester",
  });
  if (created.status !== "ok") throw new Error("label: " + created.status);
  const labelId = created.label.id;
  await appendPolicyVersion(db, {
    allowedLabelIds: [labelId],
    identifierEscalationLabelId: labelId,
    termEscalationLabelId: labelId,
    actor: "tester",
    reason: "allow open",
  });

  return {
    db,
    url,
    labelId,
    addSource: async (name) =>
      (await createSource(db, { kind: "sharepoint", name, config: {} })).id,
    addDocument: async (sourceId, externalId) =>
      (
        await upsertDocument(
          db,
          {
            sourceId,
            externalId,
            title: externalId,
            mimeType: "text/plain",
            contentHash: externalId,
            metadata: {},
            markdown: "x",
            labelId,
            gateLabelIds: [labelId],
          },
          { neverAllowLabels: [] },
        )
      ).id,
    drop: async () => {
      await close();
      await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await admin.end();
    },
  };
}

/** The Postgres error code of a failed query, through Drizzle's wrapper. */
export function pgCode(err: unknown): string | undefined {
  const e = (err as { cause?: unknown })?.cause ?? err;
  const code = (e as { code?: unknown })?.code;
  return typeof code === "string" ? code : undefined;
}

/** Runs `fn`, expecting it to fail; returns the Postgres error code. */
export async function failureCode(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (err) {
    return pgCode(err) ?? `no code: ${String(err)}`;
  }
  return "did not fail";
}
