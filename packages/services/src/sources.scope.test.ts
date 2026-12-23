import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ADMIN_SCOPE,
  DENY_ALL_SCOPE,
  NotFoundError,
  SourceCreationForbiddenError,
  StorageNotConfiguredError,
  ValidationError,
  type AuthorizationScope,
} from "@rag/core";
import type { ServiceDeps } from "./deps.js";

/**
 * The source-level confidentiality boundary, decided ONLY here. For every
 * function: admin passes, a scoped principal passes for an allowed source,
 * and a denied or deny-all principal gets the SAME NotFoundError a missing id
 * gets — before any DB read, so the two are indistinguishable.
 */

const calls: string[] = [];
const getSourceRow = vi.fn();
const insertSource = vi.fn();
const purgeSourceQuery = vi.fn();
const createPendingUpload = vi.fn();
const createIngestionJob = vi.fn();
const enqueueSync = vi.fn();

vi.mock("@rag/db", () => ({
  getSource: (...a: unknown[]) => getSourceRow(...a),
  createSource: (...a: unknown[]) => insertSource(...a),
  purgeSource: (...a: unknown[]) => purgeSourceQuery(...a),
  createPendingUpload: (...a: unknown[]) => createPendingUpload(...a),
  createIngestionJob: (...a: unknown[]) => createIngestionJob(...a),
  deleteIngestionJob: vi.fn(),
  updateIngestionJob: vi.fn(),
  listSources: vi.fn(),
  toPublicSource: ({ config: _config, ...rest }: Record<string, unknown>) =>
    rest,
}));

vi.mock("@rag/ingestion", () => ({
  enqueueSync: (...a: unknown[]) => enqueueSync(...a),
  SyncAlreadyRunningError: class extends Error {},
}));

const { createSource, getSource, triggerSync, purgeSource, stageUpload } =
  await import("./sources.js");

const SRC_A = "src-a";
const SRC_B = "src-b";
const SCOPED_A: AuthorizationScope = {
  enforcedSourceIds: [SRC_A],
  aclPrincipals: [],
};

const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn() };
const objectStore = {
  location: "bucket-1",
  put: vi.fn(async () => {
    calls.push("put");
  }),
  get: vi.fn(),
  delete: vi.fn(),
};
const deps = {
  db: {},
  queue: {},
  logger,
  objectStore,
} as unknown as ServiceDeps;

function row(id: string, kind = "custom") {
  return { id, kind, name: `Source ${id}`, config: { secret: "x" } };
}

/** The error a genuinely missing id produces, for exact-match comparison. */
async function missingError(fn: () => Promise<unknown>): Promise<unknown> {
  return fn().then(
    () => {
      throw new Error("expected a rejection");
    },
    (err: unknown) => err,
  );
}

function expectNoDbRead() {
  expect(getSourceRow).not.toHaveBeenCalled();
  expect(purgeSourceQuery).not.toHaveBeenCalled();
  expect(createIngestionJob).not.toHaveBeenCalled();
  expect(createPendingUpload).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  calls.length = 0;
  getSourceRow.mockImplementation(async (_db: unknown, id: string) => row(id));
  purgeSourceQuery.mockResolvedValue({ deleted: true, storageKeys: [] });
  createIngestionJob.mockImplementation(async () => {
    calls.push("createIngestionJob");
    return { id: "ing-1" };
  });
  createPendingUpload.mockImplementation(async () => {
    calls.push("createPendingUpload");
  });
  enqueueSync.mockImplementation(async () => {
    calls.push("enqueueSync");
    return "job-1";
  });
});

const denied: Array<[string, AuthorizationScope]> = [
  ["a scoped principal outside its allow-list", SCOPED_A],
  ["the deny-all scope", DENY_ALL_SCOPE],
];

describe("createSource", () => {
  const input = { kind: "custom" as const, name: "New", config: { a: 1 } };

  it("inserts for the admin scope and strips config", async () => {
    insertSource.mockResolvedValue(row("src-new"));
    const result = await createSource(deps, ADMIN_SCOPE, input);
    expect(insertSource).toHaveBeenCalledWith(deps.db, input);
    expect(result).toEqual({
      id: "src-new",
      kind: "custom",
      name: "Source src-new",
    });
  });

  it.each([
    ["a scoped principal, even with sources", SCOPED_A],
    ["the deny-all scope", DENY_ALL_SCOPE],
  ])("refuses %s with FORBIDDEN, inserting nothing", async (_l, scope) => {
    await expect(createSource(deps, scope, input)).rejects.toBeInstanceOf(
      SourceCreationForbiddenError,
    );
    expect(insertSource).not.toHaveBeenCalled();
  });
});

describe("getSource", () => {
  it("returns any source for the admin scope, config stripped", async () => {
    const result = await getSource(deps, ADMIN_SCOPE, SRC_B);
    expect(result).toEqual({
      id: SRC_B,
      kind: "custom",
      name: `Source ${SRC_B}`,
    });
  });

  it("returns an allowed source for a scoped principal", async () => {
    await expect(getSource(deps, SCOPED_A, SRC_A)).resolves.toMatchObject({
      id: SRC_A,
    });
  });

  it.each(denied)(
    "answers %s exactly like a missing id, without a DB read",
    async (_l, scope) => {
      const err = await missingError(() => getSource(deps, scope, SRC_B));
      expectNoDbRead();
      getSourceRow.mockResolvedValue(undefined);
      const missing = await missingError(() =>
        getSource(deps, ADMIN_SCOPE, SRC_B),
      );
      expect(err).toBeInstanceOf(NotFoundError);
      expect(err).toEqual(missing);
    },
  );
});

describe("triggerSync", () => {
  const input = { sourceId: SRC_B, mode: "incremental" as const };

  it("enqueues for the admin scope", async () => {
    await expect(triggerSync(deps, ADMIN_SCOPE, input)).resolves.toEqual({
      jobId: "job-1",
      ingestionId: "ing-1",
      mode: "incremental",
    });
  });

  it("enqueues an allowed source for a scoped principal", async () => {
    await triggerSync(deps, SCOPED_A, { ...input, sourceId: SRC_A });
    expect(enqueueSync).toHaveBeenCalledOnce();
  });

  it.each(denied)(
    "answers %s exactly like a missing id, without a DB read",
    async (_l, scope) => {
      const err = await missingError(() => triggerSync(deps, scope, input));
      expectNoDbRead();
      expect(enqueueSync).not.toHaveBeenCalled();
      getSourceRow.mockResolvedValue(undefined);
      const missing = await missingError(() =>
        triggerSync(deps, ADMIN_SCOPE, input),
      );
      expect(err).toBeInstanceOf(NotFoundError);
      expect(err).toEqual(missing);
    },
  );
});

describe("purgeSource", () => {
  it("purges any source for the admin scope", async () => {
    await expect(
      purgeSource(deps, ADMIN_SCOPE, SRC_B),
    ).resolves.toBeUndefined();
    expect(purgeSourceQuery).toHaveBeenCalledWith(deps.db, SRC_B);
  });

  it("purges an allowed source for a scoped principal", async () => {
    await purgeSource(deps, SCOPED_A, SRC_A);
    expect(purgeSourceQuery).toHaveBeenCalledWith(deps.db, SRC_A);
  });

  it.each(denied)(
    "answers %s exactly like a missing id, without a DB write",
    async (_l, scope) => {
      const err = await missingError(() => purgeSource(deps, scope, SRC_B));
      expectNoDbRead();
      purgeSourceQuery.mockResolvedValue({ deleted: false, storageKeys: [] });
      const missing = await missingError(() =>
        purgeSource(deps, ADMIN_SCOPE, SRC_B),
      );
      expect(err).toBeInstanceOf(NotFoundError);
      expect(err).toEqual(missing);
    },
  );
});

describe("stageUpload", () => {
  const file = {
    filename: "notes.txt",
    mimeType: "text/plain",
    content: Buffer.from("hello world"),
  };
  const readFile = vi.fn();

  beforeEach(() => {
    readFile.mockImplementation(async () => {
      calls.push("readFile");
      return file;
    });
  });

  it("checks the target, reads the file, then stores → records → enqueues", async () => {
    const result = await stageUpload(deps, SCOPED_A, SRC_A, readFile);

    expect(calls).toEqual([
      "readFile",
      "put",
      "createPendingUpload",
      "createIngestionJob",
      "enqueueSync",
    ]);
    expect(result).toEqual({
      jobId: "job-1",
      ingestionId: "ing-1",
      mode: "incremental",
      documentId: expect.any(String),
      filename: "notes.txt",
    });
    const key = `uploads/${SRC_A}/${result.documentId}`;
    expect(objectStore.put).toHaveBeenCalledWith(
      key,
      file.content,
      "text/plain",
    );
    expect(createPendingUpload).toHaveBeenCalledWith(deps.db, {
      sourceId: SRC_A,
      externalId: result.documentId,
      filename: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: 11,
      storageKey: key,
      storageBucket: "bucket-1",
    });
    expect(enqueueSync).toHaveBeenCalledWith(deps.queue, {
      sourceId: SRC_A,
      mode: "incremental",
      ingestionId: "ing-1",
    });
  });

  it("stages for the admin scope", async () => {
    await stageUpload(deps, ADMIN_SCOPE, SRC_B, readFile);
    expect(objectStore.put).toHaveBeenCalledOnce();
  });

  it.each(denied)(
    "answers %s exactly like a missing id, never reading the file",
    async (_l, scope) => {
      const err = await missingError(() =>
        stageUpload(deps, scope, SRC_B, readFile),
      );
      expectNoDbRead();
      expect(readFile).not.toHaveBeenCalled();
      expect(objectStore.put).not.toHaveBeenCalled();
      getSourceRow.mockResolvedValue(undefined);
      const missing = await missingError(() =>
        stageUpload(deps, ADMIN_SCOPE, SRC_B, readFile),
      );
      expect(err).toBeInstanceOf(NotFoundError);
      expect(err).toEqual(missing);
    },
  );

  it("refuses a non-custom source before reading the file", async () => {
    getSourceRow.mockResolvedValue(row(SRC_A, "sharepoint"));
    await expect(
      stageUpload(deps, SCOPED_A, SRC_A, readFile),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(readFile).not.toHaveBeenCalled();
  });

  it("refuses when no object store is configured, before reading the file", async () => {
    const noStore = { ...deps, objectStore: null } as unknown as ServiceDeps;
    await expect(
      stageUpload(noStore, SCOPED_A, SRC_A, readFile),
    ).rejects.toBeInstanceOf(StorageNotConfiguredError);
    expect(readFile).not.toHaveBeenCalled();
  });

  it("propagates the reader's own rejection without storing anything", async () => {
    const bad = new ValidationError("unsupported file type: x/y");
    readFile.mockRejectedValue(bad);
    await expect(stageUpload(deps, SCOPED_A, SRC_A, readFile)).rejects.toBe(
      bad,
    );
    expect(objectStore.put).not.toHaveBeenCalled();
    expect(createPendingUpload).not.toHaveBeenCalled();
  });
});
