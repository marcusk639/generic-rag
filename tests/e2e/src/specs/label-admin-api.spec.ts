import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import type { PgBoss } from "pg-boss";
import { getSource, type Db } from "@rag/db";
import { createCustomSource, openTestDb, truncateAll } from "../helpers/db.js";
import { buildTestApi, type TestInject } from "../helpers/api.js";
import { runOneIngestion } from "../helpers/ingestion.js";
import { FakeConnector, plainTextDoc } from "@rag/test-fixtures";

/**
 * The sensitivity-label admin API against a real database: what a label
 * admin writes over HTTP is what the gate and retrieval then enforce, the
 * deploy-time ceiling cannot be lifted through it, and nothing short of the
 * label capability can write.
 */
const LABEL_ADMIN = "e2e-labels-admin-token";
const ADMIN = "e2e-labels-plain-admin-token";

describe("E2E: sensitivity-label admin API", () => {
  let db: Db;
  let closeDb: () => Promise<void>;
  let inject: TestInject;
  let closeApi: () => Promise<void>;
  const sent: { name: string; data: unknown }[] = [];

  beforeAll(async () => {
    ({ db, close: closeDb } = openTestDb());
    const queue = {
      stop: async () => undefined,
      send: async (name: string, data: unknown) => {
        sent.push({ name, data });
        return "job";
      },
    } as unknown as PgBoss;
    const api = await buildTestApi({
      db,
      queue,
      configure: (c) => ({
        ...c,
        labels: { neverAllow: ["secret"] },
        api: {
          ...c.api,
          principals: [
            {
              token: LABEL_ADMIN,
              allowedSourceIds: [],
              isAdmin: true,
              canManageLabels: true,
              label: "labels-ops",
            },
            { token: ADMIN, allowedSourceIds: [], isAdmin: true, label: "ops" },
          ],
        },
      }),
    });
    inject = (req) =>
      api.inject({
        ...req,
        headers: {
          authorization: `Bearer ${LABEL_ADMIN}`,
          ...(req.headers ?? {}),
        },
      });
    closeApi = api.close;
  });

  beforeEach(async () => {
    await truncateAll(db);
    sent.length = 0;
  });

  afterAll(async () => {
    await closeApi();
    await closeDb();
  });

  async function create(name: string, rank: number, extra = {}) {
    const res = await inject({
      method: "POST",
      url: "/admin/labels",
      payload: { name, rank, ...extra },
    });
    expect(res.statusCode, res.body).toBe(201);
    return (res.json() as { id: string }).id;
  }

  async function policy(allowed: string[], reason = "test") {
    return inject({
      method: "POST",
      url: "/admin/label-policy",
      payload: {
        allowedLabelIds: allowed,
        identifierEscalationLabelId: null,
        termEscalationLabelId: null,
        reason,
      },
    });
  }

  it("creates labels, refuses a case-insensitive duplicate, and attributes the actor", async () => {
    await create("Open", 0, { exposeSourceUrl: true });
    const dup = await inject({
      method: "POST",
      url: "/admin/labels",
      payload: { name: "OPEN", rank: 1 },
    });
    expect(dup.statusCode).toBe(409);
    const list = await inject({ method: "GET", url: "/admin/labels" });
    expect(list.json().labels).toEqual([
      expect.objectContaining({
        name: "Open",
        createdBy: "labels-ops",
        exposeSourceUrl: true,
        neverAllow: false,
      }),
    ]);
  });

  it("an admin without the capability can read but not write", async () => {
    const asAdmin = { authorization: `Bearer ${ADMIN}` };
    expect(
      (await inject({ method: "GET", url: "/admin/labels", headers: asAdmin }))
        .statusCode,
    ).toBe(200);
    const res = await inject({
      method: "POST",
      url: "/admin/labels",
      headers: asAdmin,
      payload: { name: "Open", rank: 0 },
    });
    expect(res.statusCode).toBe(403);
    const n = await db.execute<{ n: string }>(
      sql`SELECT count(*)::text AS n FROM sensitivity_labels`,
    );
    expect(n.rows[0]?.n).toBe("0");
  });

  it("LABELS_NEVER_ALLOW: a policy allowing the label is rejected and nothing is written", async () => {
    const secret = await create("Secret", 40);
    const res = await policy([secret]);
    expect(res.statusCode).toBe(400);
    expect(res.json().error.violations).toEqual([
      { labelId: secret, problem: "never-allow" },
    ]);
    const current = await inject({ method: "GET", url: "/admin/label-policy" });
    expect(current.json().policy).toBeNull();
  });

  it("LABELS_NEVER_ALLOW: the label cannot be renamed out from under the ceiling", async () => {
    const secret = await create("Secret", 40);
    const res = await inject({
      method: "PATCH",
      url: `/admin/labels/${secret}`,
      payload: { name: "Public" },
    });
    expect(res.statusCode).toBe(409);
  });

  it("policy versions are append-only, attributed, and a tightening enqueues the sweep", async () => {
    const open = await create("Open", 0);
    const internal = await create("Internal", 10);
    expect((await policy([open, internal], "first")).statusCode).toBe(201);
    expect(sent).toEqual([]);
    const second = await policy([open], "drop internal");
    expect(second.statusCode).toBe(201);
    expect(second.json()).toMatchObject({
      tightened: true,
      sweepEnqueued: true,
      policy: { version: 2, actor: "labels-ops", reason: "drop internal" },
    });
    expect(sent.map((s) => s.name)).toEqual(["rag.label_sweep"]);
    const versions = await inject({
      method: "GET",
      url: "/admin/label-policy/versions",
    });
    expect(
      versions.json().versions.map((v: { version: number }) => v.version),
    ).toEqual([2, 1]);
  });

  it("a stale expectedVersion is refused", async () => {
    const open = await create("Open", 0);
    await policy([open]);
    const res = await inject({
      method: "POST",
      url: "/admin/label-policy",
      payload: {
        allowedLabelIds: [],
        identifierEscalationLabelId: null,
        termEscalationLabelId: null,
        reason: "stale",
        expectedVersion: 0,
      },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.currentVersion).toBe(1);
  });

  it("DELETE retires a label (the row stays) and the policy view stops serving it", async () => {
    const open = await create("Open", 0);
    await policy([open]);
    const res = await inject({
      method: "DELETE",
      url: `/admin/labels/${open}`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ retiredBy: "labels-ops" });
    const view = await inject({ method: "GET", url: "/admin/label-policy" });
    expect(view.json().servableLabelIds).toEqual([]);
    const rows = await db.execute<{ n: string }>(
      sql`SELECT count(*)::text AS n FROM sensitivity_labels`,
    );
    expect(rows.rows[0]?.n).toBe("1");
  });

  it("a source's label set over HTTP is what the next sync gates on", async () => {
    const open = await create("Open", 0);
    await policy([open]);
    const sourceId = await createCustomSource(
      db,
      "api-labelled",
      {},
      {
        labelId: null,
      },
    );
    const ingest = () =>
      runOneIngestion(
        db,
        sourceId,
        new FakeConnector([
          plainTextDoc({ externalId: "d", title: "d", text: "Plain text." }),
        ]),
      );
    expect((await ingest()).chunksCreated).toBe(0);
    const res = await inject({
      method: "PUT",
      url: `/admin/sources/${sourceId}/label`,
      payload: { labelId: open, labelSource: "declared" },
    });
    expect(res.statusCode).toBe(200);
    expect(await getSource(db, sourceId)).toMatchObject({
      labelId: open,
      labelSource: "declared",
    });
    expect((await ingest()).chunksCreated).toBeGreaterThan(0);
  });
});
