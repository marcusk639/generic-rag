import { beforeEach, describe, expect, it, vi } from "vitest";
import { handleLabelSweep } from "./label-sweep.js";
import type { WorkerDeps } from "../deps.js";

const { sweepMock } = vi.hoisted(() => ({ sweepMock: vi.fn() }));
vi.mock("@rag/ingestion", () => ({ sweepUnservableDocuments: sweepMock }));

function deps(neverAllow: string[] = []): WorkerDeps {
  const logger = { child: () => logger, info: vi.fn(), warn: vi.fn() };
  return {
    db: { tag: "db" },
    logger,
    config: { labels: { neverAllow } },
  } as unknown as WorkerDeps;
}

const job = (data: unknown) => ({ id: "j1", data }) as never;

beforeEach(() => {
  vi.clearAllMocks();
  sweepMock.mockResolvedValue({ quarantined: 0, policyVersion: 1 });
});

describe("handleLabelSweep", () => {
  it("sweeps with the worker's LABELS_NEVER_ALLOW and the job's reason", async () => {
    const d = deps(["secret"]);
    await handleLabelSweep(job({ reason: "policy v3 tightened" }), d);
    expect(sweepMock).toHaveBeenCalledWith(
      expect.objectContaining({
        db: d.db,
        neverAllow: ["secret"],
        reason: "policy v3 tightened",
      }),
    );
  });

  it("still sweeps a job with a missing or malformed reason", async () => {
    await handleLabelSweep(job(null), deps());
    expect(sweepMock).toHaveBeenCalledWith(
      expect.objectContaining({ neverAllow: [], reason: "unspecified" }),
    );
  });

  it("propagates a failure so pg-boss retries", async () => {
    sweepMock.mockRejectedValue(new Error("db down"));
    await expect(
      handleLabelSweep(job({ reason: "r" }), deps()),
    ).rejects.toThrow("db down");
  });
});
