import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Logger } from "pino";

// Fake Drive v3 surface: only the calls GDriveConnector makes.
const drive = vi.hoisted(() => ({
  about: { get: vi.fn() },
  changes: { getStartPageToken: vi.fn(), list: vi.fn() },
  files: { list: vi.fn(), get: vi.fn(), export: vi.fn() },
}));

vi.mock("./client.js", () => ({
  createDriveClient: () => drive,
}));

const { GDriveConnector } = await import("./index.js");

const noop = () => undefined;
const LOGGER = {
  info: noop,
  error: noop,
  warn: noop,
  debug: noop,
  child: () => LOGGER,
} as unknown as Logger;

function file(id: string) {
  return {
    id,
    name: `${id}.txt`,
    mimeType: "text/plain",
    modifiedTime: "2026-06-10T00:00:00.000Z",
    size: "3",
  };
}

const encode = (cursor: object): string =>
  Buffer.from(JSON.stringify(cursor), "utf8").toString("base64");
const decode = (raw: string | null): unknown =>
  raw === null ? null : JSON.parse(Buffer.from(raw, "base64").toString("utf8"));

function makeConnector() {
  return new GDriveConnector({}, { refreshToken: "x" }, LOGGER);
}

beforeEach(() => {
  vi.clearAllMocks();
  drive.changes.getStartPageToken.mockResolvedValue({
    data: { startPageToken: "start-1" },
  });
  drive.files.get.mockResolvedValue({ data: Buffer.from("abc") });
});

// Regression (B-PAGE): a page larger than the remaining budget used to be
// truncated while the cursor advanced past the whole page, silently dropping
// the rest of that page forever.
describe("GDriveConnector paging", () => {
  it("initial scan: requests pageSize=remaining and keeps an over-full page whole", async () => {
    drive.files.list.mockResolvedValue({
      data: {
        files: ["a", "b", "c", "d", "e"].map(file),
        nextPageToken: "files-p2",
      },
    });

    const result = await makeConnector().list({ maxItems: 2 });

    expect(drive.files.list).toHaveBeenCalledTimes(1);
    expect(drive.files.list.mock.calls[0]![0]).toMatchObject({ pageSize: 2 });
    expect(result.documents.map((d) => d.externalId)).toEqual([
      "a",
      "b",
      "c",
      "d",
      "e",
    ]);
    expect(decode(result.nextCursor)).toEqual({
      mode: "initial",
      pageToken: "files-p2",
      startPageToken: "start-1",
    });
    expect(result.done).toBe(false);
  });

  it("delta: requests pageSize=remaining and keeps an over-full page whole", async () => {
    drive.changes.list.mockResolvedValue({
      data: {
        changes: ["x", "y", "z"].map((id) => ({
          removed: false,
          fileId: id,
          file: file(id),
        })),
        nextPageToken: "changes-p2",
      },
    });

    const result = await makeConnector().list({
      maxItems: 1,
      cursor: encode({
        mode: "delta",
        pageToken: "changes-p1",
        startPageToken: "start-1",
      }),
    });

    expect(drive.changes.list).toHaveBeenCalledTimes(1);
    expect(drive.changes.list.mock.calls[0]![0]).toMatchObject({
      pageToken: "changes-p1",
      pageSize: 1,
    });
    expect(result.documents.map((d) => d.externalId)).toEqual(["x", "y", "z"]);
    expect(decode(result.nextCursor)).toEqual({
      mode: "delta",
      pageToken: "changes-p2",
      startPageToken: "start-1",
    });
  });

  it("caps the requested pageSize at 100", async () => {
    drive.files.list.mockResolvedValue({ data: { files: [file("a")] } });
    drive.changes.list.mockResolvedValue({
      data: { changes: [], newStartPageToken: "start-2" },
    });

    await makeConnector().list({ maxItems: 500 });

    expect(drive.files.list.mock.calls[0]![0]).toMatchObject({ pageSize: 100 });
  });
});
