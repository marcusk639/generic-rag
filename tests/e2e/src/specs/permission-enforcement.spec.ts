import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import type { PgBoss } from "pg-boss";
import {
  signInternalScopeToken,
  type AclReading,
  type CallerDirectoryFacts,
  type GroupResolver,
} from "@rag/core";
import { createSource, getSource, updateSourceCursor, type Db } from "@rag/db";
import {
  createQueue,
  enqueueContinuation,
  enqueueSync,
  JOB_NAMES,
  type SyncSourcePayload,
} from "@rag/ingestion";
import { FakeConnector, plainTextDoc } from "@rag/test-fixtures";
import {
  createCustomSource,
  ensureTestLabel,
  openTestDb,
  truncateAll,
} from "../helpers/db.js";
import { buildTestApi, type TestInject } from "../helpers/api.js";
import { runOneIngestion } from "../helpers/ingestion.js";
import { env, TEST_INTERNAL_SCOPE_SECRET } from "../env.js";

/**
 * Turning per-document permission enforcement on (D-39, Task B5), end to end:
 * the admin endpoint, the hidden window before the resync, the resync writing
 * ACLs through the real pipeline, a shared (Teams channel) token that never
 * gets document-level principals, and the race with a sync that is already
 * running when enforcement is turned on. Real Postgres, real pg-boss (its own
 * schema, dropped afterwards), real parser; the directory is a fake resolver.
 */

const ALICE = "0f8fad5b-d9cb-469f-a165-70867728950e";
const BOB = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const TENANT = "72f988bf-86f1-41af-91ab-2d7cd011db47";
const QUERY = "quarterly retention schedule";
const SP_TITLE = "Retention schedule (SharePoint)";
const OPEN_TITLE = "Retention schedule (open source)";

const directory: GroupResolver = {
  async resolve(): Promise<CallerDirectoryFacts> {
    return {
      groupIds: [],
      tenantMember: false,
      tenantId: TENANT,
      resolvedAt: Date.now(),
    };
  },
};

describe("E2E: turning permission enforcement on", () => {
  let db: Db;
  let closeDb: () => Promise<void>;
  let boss: PgBoss;
  let inject: TestInject;
  let closeApi: () => Promise<void>;
  let spSource: string;
  let openSource: string;
  const bossSchema = `pgboss_e2e_enf_${randomUUID().slice(0, 8)}`;

  const spDoc = (acl?: AclReading) => ({
    ...plainTextDoc({
      externalId: "sp-1",
      title: SP_TITLE,
      text: "The quarterly retention schedule lists which records are kept and for how long.",
    }),
    ...(acl ? { acl } : {}),
  });

  async function titlesFor(oid: string, shared = false): Promise<string[]> {
    const token = await signInternalScopeToken(
      {
        sub: oid,
        allowedSourceIds: [spSource, openSource],
        ...(shared ? { shared: true as const } : {}),
      },
      TEST_INTERNAL_SCOPE_SECRET,
    );
    const res = await inject({
      method: "POST",
      url: "/search",
      headers: { authorization: `Bearer ${token}` },
      payload: { query: QUERY, topK: 10 },
    });
    expect(res.statusCode).toBe(200);
    const { results } = res.json() as {
      results: { document: { title: string } }[];
    };
    return [...new Set(results.map((r) => r.document.title))].sort();
  }

  beforeAll(async () => {
    const handle = openTestDb();
    db = handle.db;
    closeDb = handle.close;
    await truncateAll(db);
    boss = await createQueue({
      databaseUrl: env.databaseUrl,
      schema: bossSchema,
      docsGapDigestCron: "0 6 * * 1",
      docsGapDigestTz: "UTC",
      shipAuditLogCron: "0 * * * *",
      shipAuditLogTz: "UTC",
      aclRefreshCron: "*/30 * * * *",
      aclRefreshTz: "UTC",
    });
    const api = await buildTestApi({
      db,
      queue: boss,
      groupResolver: directory,
    });
    inject = api.inject;
    closeApi = api.close;

    spSource = (
      await createSource(db, {
        kind: "sharepoint",
        name: "enforcement-sp",
        config: { siteId: "contoso.sharepoint.com,site,web" },
        labelId: await ensureTestLabel(db),
        labelSource: "declared",
      })
    ).id;
    openSource = await createCustomSource(db, "enforcement-open");
    await runOneIngestion(db, spSource, new FakeConnector([spDoc()]));
    await runOneIngestion(
      db,
      openSource,
      new FakeConnector([
        plainTextDoc({
          externalId: "open-1",
          title: OPEN_TITLE,
          text: "A second quarterly retention schedule copy that every member may read.",
        }),
      ]),
    );
  });

  afterAll(async () => {
    await closeApi();
    await boss.stop({ graceful: false, close: true });
    await db.execute(sql.raw(`DROP SCHEMA IF EXISTS "${bossSchema}" CASCADE`));
    await closeDb();
  });

  it("before enforcement both users read the SharePoint document (source mode)", async () => {
    expect(await titlesFor(ALICE)).toEqual([OPEN_TITLE, SP_TITLE].sort());
    expect(await titlesFor(BOB)).toEqual([OPEN_TITLE, SP_TITLE].sort());
  });

  it("enabling enforcement hides existing documents until the resync writes ACLs", async () => {
    const res = await inject({
      method: "POST",
      url: `/sources/${spSource}/permission-enforcement`,
      payload: { enabled: true },
    });
    expect(res.statusCode).toBe(202);
    const body = res.json() as {
      enforcePermissions: boolean;
      sync: { jobId: string; mode: string };
    };
    expect(body.enforcePermissions).toBe(true);
    expect(body.sync.mode).toBe("full");

    // The full resync is queued in pg-boss, not run inline.
    const job = await boss.getJobById<SyncSourcePayload>(
      JOB_NAMES.syncSource,
      body.sync.jobId,
    );
    expect(job?.data).toMatchObject({ sourceId: spSource, mode: "full" });

    // Hidden window: nobody scoped reads it; the open source is unaffected.
    expect(await titlesFor(ALICE)).toEqual([OPEN_TITLE]);
    expect(await titlesFor(BOB)).toEqual([OPEN_TITLE]);

    // The resync (here the pipeline driven directly) writes Alice's ACL.
    await runOneIngestion(
      db,
      spSource,
      new FakeConnector([
        spDoc({ kind: "resolved", principals: [`user:${ALICE}`] }),
      ]),
    );
    expect(await titlesFor(ALICE)).toEqual([OPEN_TITLE, SP_TITLE].sort());
    // Paired: a reader of the same source outside the ACL sees nothing new.
    expect(await titlesFor(BOB)).toEqual([OPEN_TITLE]);
  });

  it("shared channel scope excludes document-mode documents", async () => {
    // Alice is on the document's ACL (previous test), yet a channel token in
    // her name must not serve it: the other members may not be.
    expect(await titlesFor(ALICE, true)).toEqual([OPEN_TITLE]);
    // Paired: her personal (DM / web) token still reads it.
    expect(await titlesFor(ALICE, false)).toContain(SP_TITLE);
  });

  it("a sync already running when enforcement is turned on cannot cancel the full resync", async () => {
    await boss.deleteAllJobs(JOB_NAMES.syncSource);
    // A sync of the source is active (fetched by a worker) before the toggle.
    const inFlight = await enqueueSync(boss, {
      sourceId: spSource,
      mode: "incremental",
      ingestionId: randomUUID(),
    });
    const [active] = await boss.fetch<SyncSourcePayload>(JOB_NAMES.syncSource);
    expect(active?.id).toBe(inFlight);

    const res = await inject({
      method: "POST",
      url: `/sources/${spSource}/permission-enforcement`,
      payload: { enabled: true },
    });
    expect(res.statusCode).toBe(202);
    const resyncId = (res.json() as { sync: { jobId: string } }).sync.jobId;

    // The in-flight page finishes: it overwrites the cursor the toggle nulled
    // and queues its own continuation.
    await updateSourceCursor(db, spSource, "stale-delta-cursor");
    await enqueueContinuation(boss, active!.data);

    // Singleton per source: nothing else starts while it is active.
    expect(await boss.fetch(JOB_NAMES.syncSource)).toEqual([]);
    await boss.complete(JOB_NAMES.syncSource, inFlight);

    // The resync is next, still a first `full` job, so the worker starts it
    // from a null cursor (sync-source.test.ts "a first full sync starts from a
    // null cursor") whatever the stale cursor says.
    const [next] = await boss.fetch<SyncSourcePayload>(JOB_NAMES.syncSource);
    expect(next?.id).toBe(resyncId);
    expect(next?.data.mode).toBe("full");
    expect(next?.data.continuation).toBeUndefined();
    expect((await getSource(db, spSource))?.cursor).toBe("stale-delta-cursor");
  });
});
