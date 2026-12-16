import { describe, expect, it } from "vitest";
import type { Logger } from "pino";
import { ObjectStoreError } from "@rag/core";
import { FakeObjectStore } from "@rag/test-fixtures";
import {
  CustomConnector,
  type StagedUpload,
  type UploadStagingStore,
} from "./index.js";

const noop = () => undefined;
const LOGGER = {
  info: noop,
  error: noop,
  warn: noop,
  debug: noop,
  child: () => LOGGER,
} as unknown as Logger;

const SOURCE_ID = "11111111-1111-1111-1111-111111111111";

/** Staging store driven by a queue of pending uploads; claim() drains it. */
class FakeStore implements UploadStagingStore {
  claimCalls: Array<{ sourceId: string; limit: number }> = [];
  /** Ids passed to each markFailed / release call, in call order. */
  failed: string[][] = [];
  released: string[][] = [];
  failMarkFailed: Error | null = null;
  failRelease: Error | null = null;
  constructor(private pending: StagedUpload[]) {}
  async markFailed(sourceId: string, externalIds: string[]): Promise<void> {
    expect(sourceId).toBe(SOURCE_ID);
    if (this.failMarkFailed) throw this.failMarkFailed;
    this.failed.push([...externalIds]);
  }
  async release(sourceId: string, externalIds: string[]): Promise<void> {
    expect(sourceId).toBe(SOURCE_ID);
    if (this.failRelease) throw this.failRelease;
    this.released.push([...externalIds]);
  }
  async claim(sourceId: string, limit: number): Promise<StagedUpload[]> {
    this.claimCalls.push({ sourceId, limit });
    const batch = this.pending.slice(0, limit);
    this.pending = this.pending.slice(limit);
    return batch;
  }
  async get(
    _sourceId: string,
    externalId: string,
  ): Promise<StagedUpload | null> {
    return this.pending.find((u) => u.externalId === externalId) ?? null;
  }
}

function upload(
  externalId: string,
  storageKey: string,
  overrides: Partial<StagedUpload> = {},
): StagedUpload {
  return {
    externalId,
    filename: `${externalId}.pdf`,
    mimeType: "application/pdf",
    sizeBytes: 3,
    storageKey,
    uploadedAt: "2026-06-22T00:00:00.000Z",
    ...overrides,
  };
}

describe("CustomConnector", () => {
  it("validate() throws when no object store is configured", async () => {
    const connector = new CustomConnector(
      SOURCE_ID,
      new FakeStore([]),
      null,
      LOGGER,
    );
    await expect(connector.validate()).rejects.toThrow(/object store/i);
  });

  it("validate() passes when an object store is present", async () => {
    const connector = new CustomConnector(
      SOURCE_ID,
      new FakeStore([]),
      new FakeObjectStore(new Map()),
      LOGGER,
    );
    await expect(connector.validate()).resolves.toBeUndefined();
  });

  it("list() claims uploads and maps each to a SourceDocument with its bytes", async () => {
    const objects = new Map<string, Buffer>([
      ["uploads/s/a", Buffer.from("AAA")],
      ["uploads/s/b", Buffer.from("BBB")],
    ]);
    const store = new FakeStore([
      upload("a", "uploads/s/a", { filename: "alpha.pdf" }),
      upload("b", "uploads/s/b", { filename: "beta.pdf" }),
    ]);
    const connector = new CustomConnector(
      SOURCE_ID,
      store,
      new FakeObjectStore(objects),
      LOGGER,
    );

    const result = await connector.list({ maxItems: 50 });

    expect(result.done).toBe(true); // 2 claimed < 50 limit => drained
    expect(result.nextCursor).toBeNull();
    expect(result.documents).toHaveLength(2);

    const a = result.documents[0];
    const b = result.documents[1];
    if (!a || !b) throw new Error("expected two documents");
    expect(a.externalId).toBe("a");
    expect(a.title).toBe("alpha.pdf");
    expect(a.mimeType).toBe("application/pdf");
    expect(a.modifiedAt).toBe("2026-06-22T00:00:00.000Z");
    expect(a.content.toString()).toBe("AAA");
    expect(a.metadata).toMatchObject({
      title: "alpha.pdf",
      mimeType: "application/pdf",
      sizeBytes: 3,
    });
    expect(b.content.toString()).toBe("BBB");

    expect(store.claimCalls).toEqual([{ sourceId: SOURCE_ID, limit: 50 }]);
  });

  it("list() reports done=false on a full page (more may remain)", async () => {
    const objects = new Map<string, Buffer>([
      ["uploads/s/a", Buffer.from("A")],
    ]);
    const store = new FakeStore([upload("a", "uploads/s/a")]);
    const connector = new CustomConnector(
      SOURCE_ID,
      store,
      new FakeObjectStore(objects),
      LOGGER,
    );

    const result = await connector.list({ maxItems: 1 });
    expect(result.documents).toHaveLength(1);
    expect(result.done).toBe(false); // claimed === limit => maybe more
  });

  // Regression (B-CUSTOM): a full page used to return nextCursor:null with
  // done:false, so the worker's non-advancing-cursor guard saw null === null
  // and failed every sync of a source with >= 250 pending uploads.
  it("list() returns a non-null nextCursor whenever done=false", async () => {
    const pending = ["a", "b", "c", "d"].map((id, i) =>
      upload(id, `uploads/s/${id}`, {
        uploadedAt: `2026-06-22T00:00:0${i}.000Z`,
      }),
    );
    const objects = new Map<string, Buffer>(
      pending.map((u) => [u.storageKey, Buffer.from(u.externalId)]),
    );
    const connector = new CustomConnector(
      SOURCE_ID,
      new FakeStore(pending),
      new FakeObjectStore(objects),
      LOGGER,
    );

    const first = await connector.list({ maxItems: 2 });
    const second = await connector.list({
      cursor: first.nextCursor,
      maxItems: 2,
    });
    const third = await connector.list({
      cursor: second.nextCursor,
      maxItems: 2,
    });

    expect(first.done).toBe(false);
    expect(first.nextCursor).not.toBeNull();
    expect(second.done).toBe(false);
    expect(second.nextCursor).not.toBeNull();
    expect(second.nextCursor).not.toBe(first.nextCursor);
    expect(third.done).toBe(true);
    expect(third.documents).toEqual([]);
    expect(third.nextCursor).toBeNull();
  });

  // Mirrors runIngestion's page loop (packages/ingestion/src/pipeline.ts:281-384)
  // with the worker's budget (pageSize 50, PAGES_PER_RUN 5) and asserts the
  // property the worker guard needs (apps/worker/src/handlers/sync-source.ts:272):
  // a run that ends with done=false must end on a cursor != its start cursor.
  async function simulateRun(
    connector: CustomConnector,
    startCursor: string | null,
  ): Promise<{ done: boolean; nextCursor: string | null; ingested: number }> {
    let cursor = startCursor;
    let done = false;
    let ingested = 0;
    for (let pages = 0; !done && pages < 5; pages++) {
      const page = await connector.list({ cursor, maxItems: 50 });
      ingested += page.documents.length;
      cursor = page.nextCursor;
      done = page.done;
    }
    return { done, nextCursor: cursor, ingested };
  }

  it.each([
    { pending: 249, runs: [{ done: true, ingested: 249 }] },
    {
      pending: 250,
      runs: [
        { done: false, ingested: 250 },
        { done: true, ingested: 0 },
      ],
    },
    {
      pending: 251,
      runs: [
        { done: false, ingested: 250 },
        { done: true, ingested: 1 },
      ],
    },
  ])(
    "drains $pending pending uploads without a non-advancing cursor",
    async ({ pending, runs }) => {
      const uploads = Array.from({ length: pending }, (_, i) =>
        upload(`u${i}`, `uploads/s/u${i}`, {
          uploadedAt: new Date(Date.UTC(2026, 5, 22, 0, 0, i)).toISOString(),
        }),
      );
      const objects = new Map<string, Buffer>(
        uploads.map((u) => [u.storageKey, Buffer.from("x")]),
      );
      const connector = new CustomConnector(
        SOURCE_ID,
        new FakeStore(uploads),
        new FakeObjectStore(objects),
        LOGGER,
      );

      // A custom source's persisted cursor starts null (sources.cursor).
      let startCursor: string | null = null;
      for (const expected of runs) {
        const result = await simulateRun(connector, startCursor);
        expect(result).toMatchObject(expected);
        if (!result.done) {
          expect(result.nextCursor).not.toBeNull();
          expect(result.nextCursor).not.toBe(startCursor);
        }
        startCursor = result.nextCursor;
      }
    },
  );

  describe("a claimed upload whose object cannot be read", () => {
    /** Logger that records every `warn`, `error` and `info` call's arguments. */
    function recordingLogger(): {
      logger: Logger;
      warns: unknown[][];
      errors: unknown[][];
      infos: unknown[][];
    } {
      const warns: unknown[][] = [];
      const errors: unknown[][] = [];
      const infos: unknown[][] = [];
      const logger = {
        ...LOGGER,
        warn: (...args: unknown[]) => void warns.push(args),
        error: (...args: unknown[]) => void errors.push(args),
        info: (...args: unknown[]) => void infos.push(args),
      } as unknown as Logger;
      return { logger, warns, errors, infos };
    }

    /** An object store where `uploads/s/b` fails with a provider error. */
    function storeFailingOnB(objects: Map<string, Buffer>) {
      const failing = new FakeObjectStore(objects);
      const realGet = failing.get.bind(failing);
      failing.get = async (key: string) => {
        if (key === "uploads/s/b") {
          throw new ObjectStoreError(new Error("provider 503"));
        }
        return realGet(key);
      };
      return failing;
    }

    const three = [
      upload("a", "uploads/s/a", { filename: "alpha.pdf" }),
      upload("b", "uploads/s/b", { filename: "secret-beta.pdf" }),
      upload("c", "uploads/s/c", { filename: "gamma.pdf" }),
    ];

    it("skips a missing object with one warning and ingests the rest in order", async () => {
      const objects = new Map<string, Buffer>([
        ["uploads/s/a", Buffer.from("AAA")],
        ["uploads/s/c", Buffer.from("CCC")],
      ]);
      const { logger, warns, infos } = recordingLogger();
      const store = new FakeStore(three);
      const connector = new CustomConnector(
        SOURCE_ID,
        store,
        new FakeObjectStore(objects),
        logger,
      );

      const result = await connector.list({ maxItems: 50 });

      expect(result.documents.map((d) => d.externalId)).toEqual(["a", "c"]);
      expect(result.documents.map((d) => d.content.toString())).toEqual([
        "AAA",
        "CCC",
      ]);
      expect(warns).toHaveLength(1);
      expect(warns[0]?.[0]).toEqual({ sourceId: SOURCE_ID, uploadIds: ["b"] });
      // Filenames can be sensitive: none may reach the log line.
      expect(JSON.stringify([warns, infos])).not.toMatch(/secret-beta|\.pdf/);
      // The skipped upload is marked failed, not left looking "ingested".
      expect(store.failed).toEqual([["b"]]);
      expect(store.released).toEqual([]);
      expect(infos.at(-1)?.[0]).toEqual({
        sourceId: SOURCE_ID,
        claimed: 3,
        skipped: 1,
      });
    });

    it("still returns the readable documents when marking the skipped ones failed errors", async () => {
      const objects = new Map<string, Buffer>([
        ["uploads/s/a", Buffer.from("AAA")],
        ["uploads/s/c", Buffer.from("CCC")],
      ]);
      const { logger, errors } = recordingLogger();
      const store = new FakeStore(three);
      store.failMarkFailed = new Error("db down: secret-beta.pdf");
      const connector = new CustomConnector(
        SOURCE_ID,
        store,
        new FakeObjectStore(objects),
        logger,
      );

      const result = await connector.list({ maxItems: 50 });

      expect(result.documents.map((d) => d.externalId)).toEqual(["a", "c"]);
      expect(errors).toHaveLength(1);
      expect(errors[0]?.[0]).toEqual({ sourceId: SOURCE_ID, uploadIds: ["b"] });
      expect(JSON.stringify(errors)).not.toMatch(/secret-beta|db down/);
    });

    it("keeps done/nextCursor on the claimed batch, not the surviving documents", async () => {
      // A full page (claimed === limit) whose last object is missing must still
      // report more-may-remain with a progress token, not look drained.
      const objects = new Map<string, Buffer>([
        ["uploads/s/a", Buffer.from("AAA")],
        ["uploads/s/b", Buffer.from("BBB")],
      ]);
      const connector = new CustomConnector(
        SOURCE_ID,
        new FakeStore(three),
        new FakeObjectStore(objects),
        recordingLogger().logger,
      );

      const result = await connector.list({ maxItems: 3 });

      expect(result.documents.map((d) => d.externalId)).toEqual(["a", "b"]);
      expect(result.done).toBe(false);
      expect(result.nextCursor).toBe("2026-06-22T00:00:00.000Z#c");
    });

    it("fails the page on any other error and releases the whole batch back to pending", async () => {
      const objects = new Map<string, Buffer>([
        ["uploads/s/a", Buffer.from("AAA")],
        ["uploads/s/c", Buffer.from("CCC")],
      ]);
      const store = new FakeStore(three);
      const connector = new CustomConnector(
        SOURCE_ID,
        store,
        storeFailingOnB(objects),
        recordingLogger().logger,
      );

      await expect(connector.list({ maxItems: 50 })).rejects.toBeInstanceOf(
        ObjectStoreError,
      );
      // Nothing from the page is ingested, so every claimed row is retried.
      expect(store.released).toEqual([["a", "b", "c"]]);
      expect(store.failed).toEqual([]);
    });

    it("on a failed page, logs the upload id that failed, never its filename", async () => {
      const objects = new Map<string, Buffer>([
        ["uploads/s/a", Buffer.from("AAA")],
        ["uploads/s/c", Buffer.from("CCC")],
      ]);
      const { logger, errors } = recordingLogger();
      const connector = new CustomConnector(
        SOURCE_ID,
        new FakeStore(three),
        storeFailingOnB(objects),
        logger,
      );

      await expect(connector.list({ maxItems: 50 })).rejects.toBeInstanceOf(
        ObjectStoreError,
      );
      expect(errors.map((e) => e[0])).toContainEqual({
        sourceId: SOURCE_ID,
        uploadId: "b",
        released: 3,
      });
      expect(JSON.stringify(errors)).not.toMatch(/secret-beta|provider 503/);
    });

    it("on a failed page, marks the missing ones failed and releases the rest", async () => {
      const objects = new Map<string, Buffer>([
        ["uploads/s/c", Buffer.from("CCC")],
      ]);
      const store = new FakeStore(three);
      const { logger, warns } = recordingLogger();
      const connector = new CustomConnector(
        SOURCE_ID,
        store,
        storeFailingOnB(objects),
        logger,
      );

      await expect(connector.list({ maxItems: 50 })).rejects.toBeInstanceOf(
        ObjectStoreError,
      );
      expect(store.failed).toEqual([["a"]]);
      expect(store.released).toEqual([["b", "c"]]);
      expect(warns.map((w) => w[0])).toContainEqual({
        sourceId: SOURCE_ID,
        uploadIds: ["a"],
      });
    });

    it("still throws the page's own error when releasing the batch fails", async () => {
      const objects = new Map<string, Buffer>([
        ["uploads/s/a", Buffer.from("AAA")],
        ["uploads/s/c", Buffer.from("CCC")],
      ]);
      const store = new FakeStore(three);
      store.failRelease = new Error("db down: secret-beta.pdf");
      const { logger, errors } = recordingLogger();
      const connector = new CustomConnector(
        SOURCE_ID,
        store,
        storeFailingOnB(objects),
        logger,
      );

      await expect(connector.list({ maxItems: 50 })).rejects.toBeInstanceOf(
        ObjectStoreError,
      );
      // One line names the upload that failed the page; one says the release
      // itself failed. Neither carries a filename or the driver's text.
      expect(errors).toHaveLength(2);
      expect(errors.map((e) => e[0])).toContainEqual({
        sourceId: SOURCE_ID,
        uploadIds: ["a", "b", "c"],
      });
      expect(JSON.stringify(errors)).not.toMatch(/secret-beta|db down/);
    });
  });

  it("list() returns an empty, done page when nothing is pending", async () => {
    const connector = new CustomConnector(
      SOURCE_ID,
      new FakeStore([]),
      new FakeObjectStore(new Map()),
      LOGGER,
    );
    const result = await connector.list();
    expect(result.documents).toEqual([]);
    expect(result.done).toBe(true);
  });

  it("fetch() throws for an unknown external id", async () => {
    const connector = new CustomConnector(
      SOURCE_ID,
      new FakeStore([]),
      new FakeObjectStore(new Map()),
      LOGGER,
    );
    await expect(connector.fetch("nope")).rejects.toThrow(/no staged upload/i);
  });
});
