import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Logger } from "pino";

// Fake Gmail v1 surface: only the calls GmailConnector makes.
const gmail = vi.hoisted(() => ({
  users: {
    getProfile: vi.fn(),
    history: { list: vi.fn() },
    messages: {
      list: vi.fn(),
      get: vi.fn(),
      attachments: { get: vi.fn() },
    },
  },
}));

vi.mock("./client.js", () => ({
  createGmailClient: () => gmail,
}));

const { GmailConnector } = await import("./index.js");

const noop = () => undefined;
const LOGGER = {
  info: noop,
  error: noop,
  warn: noop,
  debug: noop,
  child: () => LOGGER,
} as unknown as Logger;

const b64url = (s: string): string => Buffer.from(s).toString("base64url");

/** A full message; `attachments` adds that many attachment parts. */
function message(id: string, historyId: string, attachments = 0) {
  return {
    id,
    threadId: `t-${id}`,
    historyId,
    internalDate: "1781049600000",
    payload: {
      mimeType: "multipart/mixed",
      headers: [{ name: "Subject", value: `subject ${id}` }],
      parts: [
        { mimeType: "text/plain", body: { data: b64url(`body ${id}`) } },
        ...Array.from({ length: attachments }, (_, i) => ({
          mimeType: "application/pdf",
          filename: `${id}-${i}.pdf`,
          body: { attachmentId: `${id}-att${i}`, size: 3 },
        })),
      ],
    },
  };
}

const encode = (cursor: object): string =>
  Buffer.from(JSON.stringify(cursor), "utf8").toString("base64");
const decode = (raw: string | null): unknown =>
  raw === null ? null : JSON.parse(Buffer.from(raw, "base64").toString("utf8"));

function makeConnector() {
  return new GmailConnector({}, { refreshToken: "x" }, LOGGER);
}

let messages: Record<string, ReturnType<typeof message>>;

beforeEach(() => {
  vi.clearAllMocks();
  messages = {};
  gmail.users.messages.get.mockImplementation(
    async ({ id }: { id: string }) => ({
      data: messages[id],
    }),
  );
  gmail.users.messages.attachments.get.mockResolvedValue({
    data: { data: b64url("pdf") },
  });
});

// Regression (B-PAGE): a page larger than the remaining budget used to be cut
// off mid-page (even mid-message, between a message and its attachments) while
// the cursor advanced past the whole page, so the remainder was never synced.
describe("GmailConnector paging", () => {
  it("initial scan: requests maxResults=remaining and keeps the whole page with attachments", async () => {
    messages = {
      m1: message("m1", "101"),
      m2: message("m2", "105", 2),
      m3: message("m3", "103"),
    };
    gmail.users.messages.list.mockResolvedValue({
      data: {
        messages: [{ id: "m1" }, { id: "m2" }, { id: "m3" }],
        nextPageToken: "msgs-p2",
      },
    });

    const result = await makeConnector().list({ maxItems: 2 });

    expect(gmail.users.messages.list).toHaveBeenCalledTimes(1);
    expect(gmail.users.messages.list.mock.calls[0]![0]).toMatchObject({
      maxResults: 2,
    });
    expect(result.documents.map((d) => d.externalId)).toEqual([
      "m1",
      "m2",
      "m2/m2-att0",
      "m2/m2-att1",
      "m3",
    ]);
    // historyId tracks the max over EVERY message on the page.
    expect(decode(result.nextCursor)).toEqual({
      mode: "initial",
      pageToken: "msgs-p2",
      historyId: "105",
    });
    expect(result.done).toBe(false);
  });

  it("delta: keeps every message a history page reports, including multi-message records", async () => {
    messages = {
      d1: message("d1", "201", 1),
      d2: message("d2", "202"),
      d3: message("d3", "203"),
    };
    gmail.users.history.list.mockResolvedValue({
      data: {
        history: [
          {
            messagesAdded: [
              { message: { id: "d1" } },
              { message: { id: "d2" } },
            ],
          },
          { labelsAdded: [{ message: { id: "d3" } }] },
        ],
        historyId: "250",
        nextPageToken: "hist-p2",
      },
    });

    const result = await makeConnector().list({
      maxItems: 1,
      cursor: encode({ mode: "delta", pageToken: null, historyId: "200" }),
    });

    expect(gmail.users.history.list).toHaveBeenCalledTimes(1);
    expect(gmail.users.history.list.mock.calls[0]![0]).toMatchObject({
      startHistoryId: "200",
      maxResults: 1,
    });
    expect(result.documents.map((d) => d.externalId)).toEqual([
      "d1",
      "d1/d1-att0",
      "d2",
      "d3",
    ]);
    expect(decode(result.nextCursor)).toEqual({
      mode: "delta",
      pageToken: "hist-p2",
      historyId: "250",
    });
    expect(result.done).toBe(false);
  });
});

// Regression: the delta loop swallowed every `messages.get` failure as "message
// disappeared", so a throttled or unauthorized read skipped the message while
// the cursor advanced past it — silent loss. Only a deleted message may skip.
describe("GmailConnector delta message reads", () => {
  function historyPage(...ids: string[]) {
    gmail.users.history.list.mockResolvedValue({
      data: {
        history: [{ messagesAdded: ids.map((id) => ({ message: { id } })) }],
        historyId: "250",
      },
    });
  }
  const deltaList = () =>
    makeConnector().list({
      maxItems: 10,
      cursor: encode({ mode: "delta", pageToken: null, historyId: "200" }),
    });
  const failWith = (status: number) =>
    Object.assign(new Error(`status ${status}`), { status });

  it.each([429, 401, 503])(
    "fails the page when a message read returns %d",
    async (status) => {
      messages = { d1: message("d1", "201") };
      historyPage("d1", "d2");
      gmail.users.messages.get.mockImplementation(
        async ({ id }: { id: string }) => {
          if (id === "d2") throw failWith(status);
          return { data: messages[id] };
        },
      );
      await expect(deltaList()).rejects.toThrow(/gmail messages\.get d2/);
    },
  );

  it.each([404, 410])(
    "skips a message deleted upstream (%d) and keeps the rest",
    async (status) => {
      messages = { d1: message("d1", "201") };
      historyPage("d1", "d2");
      gmail.users.messages.get.mockImplementation(
        async ({ id }: { id: string }) => {
          if (id === "d2") throw failWith(status);
          return { data: messages[id] };
        },
      );
      const result = await deltaList();
      expect(result.documents.map((d) => d.externalId)).toEqual(["d1"]);
      expect(result.done).toBe(true);
    },
  );
});
