import { describe, expect, it, vi } from "vitest";
import type { PgBoss } from "pg-boss";
import {
  enqueueAclRefresh,
  enqueueContinuation,
  enqueueSync,
  JOB_NAMES,
  REFRESH_ACLS_EXPIRE_SECONDS,
  SYNC_EXPIRE_SECONDS,
} from "./queue.js";
import { SyncAlreadyRunningError } from "./errors.js";

function fakeBoss(sendReturn: string | null) {
  const send = vi.fn(
    (
      _name: string,
      _data: Record<string, unknown>,
      _opts: { singletonKey?: string; expireInSeconds?: number },
    ): Promise<string | null> => Promise.resolve(sendReturn),
  );
  return { boss: { send } as unknown as PgBoss, send };
}

const PAYLOAD = {
  sourceId: "s1",
  mode: "incremental" as const,
  ingestionId: "ing-1",
};

describe("enqueueSync", () => {
  it("sends with the per-source singletonKey and bounded expiry", async () => {
    const { boss, send } = fakeBoss("job-1");
    const id = await enqueueSync(boss, PAYLOAD);
    expect(id).toBe("job-1");
    const [, , opts] = send.mock.calls[0]!;
    expect(opts.singletonKey).toBe("sync:s1");
    expect(opts.expireInSeconds).toBe(SYNC_EXPIRE_SECONDS);
  });

  it("throws SyncAlreadyRunningError when pg-boss drops the insert (null)", async () => {
    const { boss } = fakeBoss(null);
    await expect(enqueueSync(boss, PAYLOAD)).rejects.toBeInstanceOf(
      SyncAlreadyRunningError,
    );
  });
});

describe("enqueueContinuation", () => {
  it("marks the job a continuation and increments the continuation count", async () => {
    const { boss, send } = fakeBoss("job-2");
    const id = await enqueueContinuation(boss, {
      ...PAYLOAD,
      continuationCount: 4,
    });
    expect(id).toBe("job-2");
    const [, data, opts] = send.mock.calls[0]!;
    expect(data).toMatchObject({
      sourceId: "s1",
      ingestionId: "ing-1",
      continuation: true,
      continuationCount: 5,
    });
    // Same singletonKey → serialized behind the active job under singleton policy.
    expect(opts.singletonKey).toBe("sync:s1");
  });

  it("treats an absent prior count as 0 (first continuation = 1)", async () => {
    const { boss, send } = fakeBoss("job-3");
    await enqueueContinuation(boss, PAYLOAD);
    const [, data] = send.mock.calls[0]!;
    expect(data).toMatchObject({ continuationCount: 1 });
  });

  it("propagates a null return (caller treats it as an error)", async () => {
    const { boss } = fakeBoss(null);
    await expect(enqueueContinuation(boss, PAYLOAD)).resolves.toBeNull();
  });
});

describe("sync send options", () => {
  // A continuation only queues behind its own active job if it is sent with
  // the same singletonKey, and it should retry and expire like the first job.
  it("are identical for the first job and a continuation", async () => {
    const first = fakeBoss("job-1");
    const next = fakeBoss("job-2");
    await enqueueSync(first.boss, PAYLOAD);
    await enqueueContinuation(next.boss, PAYLOAD);
    const [, , firstOpts] = first.send.mock.calls[0]!;
    const [, , nextOpts] = next.send.mock.calls[0]!;
    expect(nextOpts).toEqual(firstOpts);
    expect(firstOpts).toEqual({
      singletonKey: "sync:s1",
      retryLimit: 3,
      retryDelay: 60,
      retryBackoff: true,
      expireInSeconds: SYNC_EXPIRE_SECONDS,
    });
  });
});

describe("enqueueAclRefresh", () => {
  it("sends one refresh per source under a per-source singletonKey with a bounded expiry", async () => {
    const { boss, send } = fakeBoss("job-9");
    await expect(enqueueAclRefresh(boss, { sourceId: "s1" })).resolves.toBe(
      "job-9",
    );
    const [name, data, opts] = send.mock.calls[0]!;
    expect(name).toBe(JOB_NAMES.refreshAcls);
    expect(data).toEqual({ sourceId: "s1" });
    expect(opts.singletonKey).toBe("acl:s1");
    expect(opts.expireInSeconds).toBe(REFRESH_ACLS_EXPIRE_SECONDS);
  });

  it("returns null when a refresh of that source is already queued (stately dedupe)", async () => {
    const { boss } = fakeBoss(null);
    await expect(
      enqueueAclRefresh(boss, { sourceId: "s1" }),
    ).resolves.toBeNull();
  });
});
