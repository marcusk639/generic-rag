import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Principal } from "@rag/core";
import type { ServiceDeps } from "./deps.js";
import { LabelAdminForbiddenError } from "./errors.js";

const db = vi.hoisted(() => ({
  listLabels: vi.fn(),
  getLabel: vi.fn(),
  createLabel: vi.fn(),
  updateLabel: vi.fn(),
  retireLabel: vi.fn(),
  getCurrentPolicy: vi.fn(),
  listPolicyVersions: vi.fn(),
  appendPolicyVersion: vi.fn(),
  setSourceLabel: vi.fn(),
  getSource: vi.fn(),
}));
const { enqueueLabelSweep } = vi.hoisted(() => ({
  enqueueLabelSweep: vi.fn(),
}));
vi.mock("@rag/db", () => ({
  ...db,
  toLabelRef: (r: {
    id: string;
    name: string;
    rank: number;
    retiredAt: unknown;
  }) => ({
    id: r.id,
    name: r.name,
    rank: r.rank,
    retired: r.retiredAt !== null,
  }),
}));
vi.mock("@rag/ingestion", () => ({ enqueueLabelSweep }));

const svc = await import("./labels.js");

const row = (id: string, name: string, over: Record<string, unknown> = {}) => ({
  id,
  name,
  rank: 0,
  externalId: null,
  exposeSourceUrl: false,
  description: null,
  createdAt: new Date(),
  createdBy: "seed",
  updatedAt: null,
  updatedBy: null,
  retiredAt: null,
  retiredBy: null,
  ...over,
});
const OPEN = row("11111111-1111-4111-8111-111111111111", "Open");
const SECRET = row("44444444-4444-4444-8444-444444444444", "Secret", {
  externalId: "GUID-S",
});

const LABEL_ADMIN: Principal = {
  kind: "admin",
  actor: "ops",
  canManageLabels: true,
};
const PLAIN_ADMIN: Principal = { kind: "admin", actor: "ops" };
const PROMPT_ADMIN: Principal = {
  kind: "admin",
  actor: "ops",
  canManagePrompts: true,
};
const SCOPED: Principal = {
  kind: "scoped",
  allowedSourceIds: [],
  actor: "s",
  canManageLabels: true,
} as never;

function deps(neverAllow: string[] = []) {
  return {
    db: {},
    queue: {},
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    neverAllowLabels: neverAllow,
  } as unknown as ServiceDeps;
}

beforeEach(() => {
  vi.clearAllMocks();
  db.listLabels.mockResolvedValue([OPEN, SECRET]);
  db.getLabel.mockImplementation(async (_db: unknown, id: string) =>
    [OPEN, SECRET].find((l) => l.id === id),
  );
  db.getCurrentPolicy.mockResolvedValue(null);
  enqueueLabelSweep.mockResolvedValue("job-1");
});

describe("label admin — authorization", () => {
  /** Every write, with arguments that would otherwise succeed. */
  const writes: [string, unknown[]][] = [
    ["createSensitivityLabel", [{ name: "X", rank: 1 }]],
    ["updateSensitivityLabel", [OPEN.id, { rank: 2 }]],
    ["retireSensitivityLabel", [OPEN.id]],
    [
      "appendLabelPolicy",
      [
        {
          allowedLabelIds: [],
          identifierEscalationLabelId: null,
          termEscalationLabelId: null,
          reason: "r",
        },
      ],
    ],
    [
      "setSourceSensitivityLabel",
      ["src", { labelId: null, labelSource: "declared" }],
    ],
  ];

  it.each([
    ["no principal", null],
    ["a scoped principal (even one carrying the flag)", SCOPED],
    ["an admin without the capability", PLAIN_ADMIN],
    ["a prompt admin", PROMPT_ADMIN],
  ])(
    "refuses every write for %s, before any database access",
    async (_n, principal) => {
      const service = svc as unknown as Record<
        string,
        (...a: unknown[]) => Promise<unknown>
      >;
      for (const [name, args] of writes) {
        await expect(
          service[name]!(deps(), principal, ...args),
          name,
        ).rejects.toBeInstanceOf(LabelAdminForbiddenError);
      }
      for (const fn of Object.values(db)) expect(fn).not.toHaveBeenCalled();
    },
  );

  it("lets any admin READ the catalogue and policy, but no scoped principal", async () => {
    await expect(
      svc.listSensitivityLabels(deps(), PLAIN_ADMIN),
    ).resolves.toHaveLength(2);
    await expect(
      svc.getLabelPolicy(deps(), PLAIN_ADMIN),
    ).resolves.toBeDefined();
    await expect(
      svc.listSensitivityLabels(deps(), SCOPED),
    ).rejects.toBeInstanceOf(LabelAdminForbiddenError);
    await expect(
      svc.listLabelPolicyVersions(deps(), null),
    ).rejects.toBeInstanceOf(LabelAdminForbiddenError);
  });

  it("attributes a write to the principal's actor", async () => {
    db.createLabel.mockResolvedValue({ status: "ok", label: OPEN });
    await svc.createSensitivityLabel(deps(), LABEL_ADMIN, {
      name: "Open",
      rank: 0,
    });
    expect(db.createLabel).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ createdBy: "ops", exposeSourceUrl: false }),
    );
  });
});

describe("label admin — LABELS_NEVER_ALLOW", () => {
  it("rejects a policy that allows a never-allow label, whatever its case", async () => {
    const out = await svc.appendLabelPolicy(deps(["SECRET"]), LABEL_ADMIN, {
      allowedLabelIds: [OPEN.id, SECRET.id],
      identifierEscalationLabelId: null,
      termEscalationLabelId: null,
      reason: "try",
    });
    expect(out).toEqual({
      status: "invalid",
      violations: [{ labelId: SECRET.id, problem: "never-allow" }],
    });
    expect(db.appendPolicyVersion).not.toHaveBeenCalled();
  });

  it("refuses to rename a never-allow label or change its external id", async () => {
    for (const patch of [
      { name: "Public" },
      { externalId: "other" },
      { externalId: null },
    ]) {
      expect(
        await svc.updateSensitivityLabel(
          deps(["secret"]),
          LABEL_ADMIN,
          SECRET.id,
          patch,
        ),
      ).toEqual({ status: "never_allow_locked" });
    }
    expect(db.updateLabel).not.toHaveBeenCalled();
  });

  it("allows other edits of a never-allow label, and a case-only external-id restatement", async () => {
    db.updateLabel.mockResolvedValue({ status: "ok", label: SECRET });
    for (const patch of [
      { rank: 50 },
      { name: "SECRET" },
      { externalId: "guid-s" },
    ]) {
      expect(
        await svc.updateSensitivityLabel(
          deps(["secret"]),
          LABEL_ADMIN,
          SECRET.id,
          patch,
        ),
      ).toMatchObject({ status: "ok" });
    }
  });

  it("marks never-allow labels in the catalogue view", async () => {
    const labels = await svc.listSensitivityLabels(
      deps(["secret"]),
      PLAIN_ADMIN,
    );
    expect(labels.map((l) => [l.name, l.neverAllow])).toEqual([
      ["Open", false],
      ["Secret", true],
    ]);
  });
});

describe("label admin — policy versions and the sweep", () => {
  const append = (allowed: string[]) =>
    svc.appendLabelPolicy(deps(), LABEL_ADMIN, {
      allowedLabelIds: allowed,
      identifierEscalationLabelId: SECRET.id,
      termEscalationLabelId: null,
      reason: "change",
      expectedVersion: 1,
    });

  it("enqueues the quarantine sweep when a label leaves the allow-list", async () => {
    db.appendPolicyVersion.mockResolvedValue({
      status: "ok",
      previous: { version: 1, allowedLabelIds: [OPEN.id, SECRET.id] },
      policy: { version: 2, allowedLabelIds: [OPEN.id] },
    });
    expect(await append([OPEN.id])).toMatchObject({
      status: "ok",
      tightened: true,
      sweepEnqueued: true,
    });
    expect(db.appendPolicyVersion).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        actor: "ops",
        reason: "change",
        expectedVersion: 1,
      }),
    );
    expect(enqueueLabelSweep).toHaveBeenCalledTimes(1);
  });

  it("does not sweep a loosening", async () => {
    db.appendPolicyVersion.mockResolvedValue({
      status: "ok",
      previous: { version: 1, allowedLabelIds: [OPEN.id] },
      policy: { version: 2, allowedLabelIds: [OPEN.id, SECRET.id] },
    });
    expect(await append([OPEN.id, SECRET.id])).toMatchObject({
      tightened: false,
      sweepEnqueued: false,
    });
    expect(enqueueLabelSweep).not.toHaveBeenCalled();
  });

  it("reports a failed enqueue without failing the committed write", async () => {
    db.appendPolicyVersion.mockResolvedValue({
      status: "ok",
      previous: { version: 1, allowedLabelIds: [OPEN.id, SECRET.id] },
      policy: { version: 2, allowedLabelIds: [OPEN.id] },
    });
    enqueueLabelSweep.mockRejectedValue(new Error("queue down"));
    expect(await append([OPEN.id])).toMatchObject({
      status: "ok",
      sweepEnqueued: false,
    });
  });

  it("passes a stale write through", async () => {
    db.appendPolicyVersion.mockResolvedValue({
      status: "stale",
      currentVersion: 4,
    });
    expect(await append([OPEN.id])).toEqual({
      status: "stale",
      currentVersion: 4,
    });
  });

  it("rejects a retired or unknown escalation label", async () => {
    db.listLabels.mockResolvedValue([
      OPEN,
      { ...SECRET, retiredAt: new Date() },
    ]);
    expect(await append([OPEN.id])).toEqual({
      status: "invalid",
      violations: [{ labelId: SECRET.id, problem: "retired" }],
    });
  });

  it("retiring and editing a label both enqueue the sweep", async () => {
    db.retireLabel.mockResolvedValue({ status: "ok", label: OPEN });
    db.updateLabel.mockResolvedValue({ status: "ok", label: OPEN });
    await svc.retireSensitivityLabel(deps(), LABEL_ADMIN, OPEN.id);
    await svc.updateSensitivityLabel(deps(), LABEL_ADMIN, OPEN.id, { rank: 3 });
    expect(enqueueLabelSweep).toHaveBeenCalledTimes(2);
  });

  it("reports the servable subset of the current policy", async () => {
    db.getCurrentPolicy.mockResolvedValue({
      version: 2,
      allowedLabelIds: [OPEN.id, SECRET.id],
      identifierEscalationLabelId: null,
      termEscalationLabelId: null,
    });
    const view = await svc.getLabelPolicy(deps(["secret"]), PLAIN_ADMIN);
    expect(view.servableLabelIds).toEqual([OPEN.id]);
  });
});

describe("label admin — a source's label", () => {
  it("sets a live label", async () => {
    db.getSource.mockResolvedValue({ id: "src" });
    db.setSourceLabel.mockResolvedValue(true);
    expect(
      await svc.setSourceSensitivityLabel(deps(), LABEL_ADMIN, "src", {
        labelId: OPEN.id,
        labelSource: "file",
      }),
    ).toEqual({ status: "ok" });
    expect(db.setSourceLabel).toHaveBeenCalledWith({}, "src", {
      labelId: OPEN.id,
      labelSource: "file",
    });
  });

  it("refuses a retired or unknown label, and an unknown source", async () => {
    db.getSource.mockResolvedValue(undefined);
    db.getLabel.mockResolvedValueOnce({ ...OPEN, retiredAt: new Date() });
    expect(
      await svc.setSourceSensitivityLabel(deps(), LABEL_ADMIN, "src", {
        labelId: OPEN.id,
        labelSource: "declared",
      }),
    ).toEqual({ status: "retired" });
    db.getLabel.mockResolvedValueOnce(undefined);
    expect(
      await svc.setSourceSensitivityLabel(deps(), LABEL_ADMIN, "src", {
        labelId: OPEN.id,
        labelSource: "declared",
      }),
    ).toEqual({ status: "not_found", what: "label" });
    expect(
      await svc.setSourceSensitivityLabel(deps(), LABEL_ADMIN, "src", {
        labelId: null,
        labelSource: "declared",
      }),
    ).toEqual({ status: "not_found", what: "source" });
    expect(db.setSourceLabel).not.toHaveBeenCalled();
  });
});
