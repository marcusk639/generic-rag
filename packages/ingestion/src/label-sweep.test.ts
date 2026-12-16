import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Logger } from "pino";
import type { Db } from "@rag/db";

const { quarantineMock, getCurrentPolicyMock } = vi.hoisted(() => ({
  quarantineMock: vi.fn(),
  getCurrentPolicyMock: vi.fn(),
}));
vi.mock("@rag/db", () => ({
  quarantineUnservableDocuments: quarantineMock,
  getCurrentPolicy: getCurrentPolicyMock,
}));

const { sweepUnservableDocuments } = await import("./label-sweep.js");

const db = {} as Db;
function recordingLog() {
  const lines: Record<string, unknown>[] = [];
  const log = {
    info: (o: Record<string, unknown>) => lines.push(o),
    warn: (o: Record<string, unknown>) => lines.push(o),
  } as unknown as Logger;
  return { log, lines };
}

beforeEach(() => {
  vi.clearAllMocks();
  getCurrentPolicyMock.mockResolvedValue({ version: 7 });
});

describe("sweepUnservableDocuments", () => {
  it("quarantines against the CURRENT policy and the ceiling, recording the policy version in the reason", async () => {
    quarantineMock.mockResolvedValue([
      {
        id: "d1",
        sourceId: "s1",
        externalId: "e1",
        labelId: "l",
        labelName: "Internal",
      },
    ]);
    const { log, lines } = recordingLog();
    const result = await sweepUnservableDocuments({
      db,
      neverAllow: ["secret"],
      reason: "policy tightened",
      log,
    });
    expect(result).toEqual({ quarantined: 1, policyVersion: 7 });
    expect(quarantineMock).toHaveBeenCalledWith(
      db,
      ["secret"],
      "label sweep (policy v7): policy tightened",
    );
    // Counts and label names only: never document titles or ids in the log.
    expect(lines).toContainEqual(
      expect.objectContaining({
        marker: "labels.sweep.quarantined",
        quarantined: 1,
        labels: ["Internal"],
      }),
    );
    expect(JSON.stringify(lines)).not.toContain("e1");
  });

  it("with no policy at all, still sweeps: nothing is servable", async () => {
    getCurrentPolicyMock.mockResolvedValue(null);
    quarantineMock.mockResolvedValue([]);
    const { log } = recordingLog();
    const result = await sweepUnservableDocuments({
      db,
      neverAllow: [],
      reason: "worker start",
      log,
    });
    expect(result).toEqual({ quarantined: 0, policyVersion: null });
    expect(quarantineMock).toHaveBeenCalledWith(
      db,
      [],
      "label sweep (no policy): worker start",
    );
  });

  it("lets a database failure propagate so the job retries", async () => {
    quarantineMock.mockRejectedValue(new Error("db down"));
    const { log } = recordingLog();
    await expect(
      sweepUnservableDocuments({ db, neverAllow: [], reason: "r", log }),
    ).rejects.toThrow("db down");
  });
});
