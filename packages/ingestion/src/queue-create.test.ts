import { beforeEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({
  ctor: [] as unknown[],
  createQueue: [] as [string, Record<string, unknown>][],
  updateQueue: [] as unknown[],
  schedule: [] as unknown[][],
}));

vi.mock("pg-boss", () => ({
  PgBoss: class {
    constructor(opts: unknown) {
      calls.ctor.push(opts);
    }
    on() {}
    async start() {}
    async createQueue(name: string, opts: Record<string, unknown>) {
      calls.createQueue.push([name, opts]);
    }
    async updateQueue(...args: unknown[]) {
      calls.updateQueue.push(args);
    }
    async schedule(...args: unknown[]) {
      calls.schedule.push(args);
    }
  },
}));

const { createQueue, JOB_NAMES, COMPLETED_JOB_RETENTION_SECONDS } =
  await import("./queue.js");

const OPTS = {
  databaseUrl: "postgres://x/y",
  docsGapDigestCron: "0 9 * * 1",
  docsGapDigestTz: "UTC",
  shipAuditLogCron: "*/5 * * * *",
  shipAuditLogTz: "UTC",
  aclRefreshCron: "*/30 * * * *",
  aclRefreshTz: "Europe/Berlin",
};

describe("createQueue ACL refresh", () => {
  beforeEach(() => {
    calls.createQueue.length = 0;
    calls.schedule.length = 0;
  });

  it("schedules the ACL refresh tick with the configured cron and tz", async () => {
    await createQueue(OPTS);
    expect(calls.schedule).toContainEqual([
      JOB_NAMES.refreshAclsSchedule,
      "*/30 * * * *",
      undefined,
      { tz: "Europe/Berlin" },
    ]);
  });

  it("creates the per-source refresh queue stately: one queued and one active per source", async () => {
    await createQueue(OPTS);
    const refresh = calls.createQueue.find(
      ([n]) => n === JOB_NAMES.refreshAcls,
    );
    expect(refresh?.[1]).toMatchObject({ policy: "stately" });
  });
});

describe("createQueue connection", () => {
  beforeEach(() => {
    calls.ctor.length = 0;
  });

  it("pg-boss receives discrete fields and the password function", async () => {
    await createQueue({
      ...OPTS,
      databaseUrl: "postgresql://id-rag-core@db.example:5432/rag",
      auth: {
        kind: "entra",
        scope: "https://ossrdbms-aad.database.windows.net/.default",
      },
      tokenSource: () => async () => "entra-token",
    });
    const opts = calls.ctor[0] as Record<string, unknown>;
    expect(opts).not.toHaveProperty("connectionString");
    expect(opts).toMatchObject({
      host: "db.example",
      port: 5432,
      user: "id-rag-core",
      database: "rag",
    });
    expect(typeof opts.password).toBe("function");
    await expect((opts.password as () => Promise<string>)()).resolves.toBe(
      "entra-token",
    );
  });

  it("password mode still passes no connectionString", async () => {
    await createQueue({ ...OPTS, databaseUrl: "postgres://u:p@h/db" });
    const opts = calls.ctor[0] as Record<string, unknown>;
    expect(opts).not.toHaveProperty("connectionString");
    expect(opts).toMatchObject({ host: "h", user: "u", password: "p" });
  });
});

describe("createQueue (pg-boss >=11)", () => {
  beforeEach(() => {
    calls.ctor.length = 0;
    calls.createQueue.length = 0;
    calls.updateQueue.length = 0;
  });

  it("sets the sync queue's singleton policy at creation, never via updateQueue", async () => {
    // pg-boss >=11 throws "queue policy cannot be changed after creation"
    // from updateQueue({ policy }) — even when the policy is unchanged.
    await createQueue(OPTS);
    const sync = calls.createQueue.find(([n]) => n === JOB_NAMES.syncSource);
    expect(sync?.[1]).toMatchObject({ policy: "singleton" });
    expect(calls.updateQueue).toEqual([]);
  });

  it("creates every queue with the 24h completed-job retention", async () => {
    await createQueue(OPTS);
    expect(calls.createQueue.map(([n]) => n).sort()).toEqual(
      Object.values(JOB_NAMES).sort(),
    );
    for (const [, opts] of calls.createQueue) {
      expect(opts.deleteAfterSeconds).toBe(COMPLETED_JOB_RETENTION_SECONDS);
    }
  });

  // U4-SSL: pg-boss opens its own pool, which used to ignore DATABASE_SSL even
  // when the app pool honoured it.
  it("passes the ssl option through to pg-boss's pool", async () => {
    await createQueue({ ...OPTS, ssl: { rejectUnauthorized: false } });
    expect(calls.ctor[0]).toMatchObject({
      ssl: { rejectUnauthorized: false },
    });
  });

  it("sets no ssl key when none is given (a URL sslmode still applies)", async () => {
    await createQueue(OPTS);
    expect(calls.ctor[0]).not.toHaveProperty("ssl");
  });

  it("does not default to the v10 `pgboss` schema pg-boss >=11 cannot migrate", async () => {
    await createQueue(OPTS);
    expect(calls.ctor[0]).toMatchObject({ schema: "pgboss_v12" });
  });
});
