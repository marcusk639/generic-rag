import { Readable } from "node:stream";
import {
  AnonymousCredential,
  BlobServiceClient,
  StorageSharedKeyCredential,
  generateBlobSASQueryParameters,
  BlobSASPermissions,
  SASProtocol,
  type StoragePipelineOptions,
  type UserDelegationKey,
} from "@azure/storage-blob";
import {
  DefaultAzureCredential,
  ManagedIdentityCredential,
} from "@azure/identity";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EgressError,
  EgressPolicy,
  ObjectNotFoundError,
  ObjectStoreError,
} from "@rag/core";
import {
  AzureBlobObjectStore,
  type AzureBlobObjectStoreOptions,
} from "./azure-blob-object-store.js";

// No test reaches Entra ID or the instance metadata endpoint.
vi.mock("@azure/identity", () => {
  const credential = function (this: object) {
    return { getToken: async () => ({ token: "t", expiresOnTimestamp: 0 }) };
  };
  return {
    ManagedIdentityCredential: vi.fn(credential),
    DefaultAzureCredential: vi.fn(credential),
  };
});

const HOST = "acct.blob.core.windows.net";
const ACCOUNT_URL = `https://${HOST}`;
const T0 = Date.parse("2026-12-13T10:00:00Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** A placeholder account key (base64), never a real one. */
const ACCOUNT_KEY = Buffer.from("not-a-real-key").toString("base64");

// ---------------------------------------------------------------------------
// A fake transport: the real SDK pipeline runs, nothing reaches the network.
// ---------------------------------------------------------------------------

type HttpClient = NonNullable<StoragePipelineOptions["httpClient"]>;
type HttpRequest = Parameters<HttpClient["sendRequest"]>[0];
interface Reply {
  status: number;
  headers?: Record<string, string>;
  body?: string | Readable;
}

/** The legacy `HttpHeadersLike` the storage SDK's `httpClient` option takes. */
function headersLike(init: Record<string, string>) {
  const map = new Map(
    Object.entries(init).map(([k, v]) => [k.toLowerCase(), v]),
  );
  const self = {
    get: (n: string) => map.get(n.toLowerCase()),
    contains: (n: string) => map.has(n.toLowerCase()),
    set: (n: string, v: string | number | boolean) =>
      void map.set(n.toLowerCase(), String(v)),
    remove: (n: string) => map.delete(n.toLowerCase()),
    rawHeaders: () => Object.fromEntries(map),
    headersArray: () => [...map].map(([name, value]) => ({ name, value })),
    headerNames: () => [...map.keys()],
    headerValues: () => [...map.values()],
    toJson: () => Object.fromEntries(map),
    clone: () => headersLike(Object.fromEntries(map)),
  };
  return self;
}

function fakeTransport(reply: (req: HttpRequest) => Reply) {
  const requests: HttpRequest[] = [];
  const httpClient = {
    async sendRequest(req: HttpRequest) {
      requests.push(req);
      const r = reply(req);
      return {
        request: req,
        status: r.status,
        headers: headersLike(r.headers ?? {}),
        bodyAsText: typeof r.body === "string" ? r.body : undefined,
        readableStreamBody: typeof r.body === "object" ? r.body : undefined,
      };
    },
  } as unknown as HttpClient;
  return { requests, httpClient };
}

/** A storage error reply carrying provider text that must never escape. */
function storageError(status: number, code: string): Reply {
  return {
    status,
    headers: { "x-ms-error-code": code, "content-type": "application/xml" },
    body:
      `<?xml version="1.0" encoding="utf-8"?><Error><Code>${code}</Code>` +
      "<Message>secret-account internal detail RequestId:abc</Message></Error>",
  };
}

function realClient(
  httpClient: HttpClient,
  extra: Record<string, unknown> = {},
): BlobServiceClient {
  return new BlobServiceClient(ACCOUNT_URL, new AnonymousCredential(), {
    httpClient,
    retryOptions: { maxTries: 1 },
    ...extra,
  } as StoragePipelineOptions);
}

function store(
  extra: Partial<AzureBlobObjectStoreOptions> = {},
): AzureBlobObjectStore {
  return new AzureBlobObjectStore({
    accountUrl: ACCOUNT_URL,
    container: "docs",
    auth: "managed-identity",
    keyPrefix: "originals/",
    egressPolicy: new EgressPolicy([HOST]),
    ...extra,
  });
}

async function readAll(body: Readable): Promise<string> {
  const parts: Buffer[] = [];
  for await (const chunk of body) parts.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(parts).toString("utf8");
}

function expectHidden(err: unknown): void {
  expect(err).toBeInstanceOf(ObjectStoreError);
  const e = err as ObjectStoreError;
  expect(e.message).not.toMatch(/secret-account|RequestId|acct/);
  expect((e.cause as { statusCode?: number }).statusCode).toBeTypeOf("number");
}

afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------

describe("AzureBlobObjectStore: put / get / delete", () => {
  it("reports a non-secret location with the account and container", () => {
    const { httpClient } = fakeTransport(() => ({ status: 200 }));
    expect(store({ serviceClient: realClient(httpClient) }).location).toBe(
      "azure-blob://acct/docs",
    );
  });

  it("put uploads to the prefixed key with the content type", async () => {
    const t = fakeTransport(() => ({ status: 201 }));
    await store({ serviceClient: realClient(t.httpClient) }).put(
      "k",
      Buffer.from("hello"),
      "application/pdf",
    );
    expect(t.requests).toHaveLength(1);
    const [req] = t.requests;
    expect(req?.method).toBe("PUT");
    expect(new URL(req!.url).pathname).toBe("/docs/originals/k");
    expect(req?.headers.get("x-ms-blob-content-type")).toBe("application/pdf");
  });

  it("get returns the body stream, content type and length", async () => {
    const t = fakeTransport(() => ({
      status: 200,
      headers: {
        "content-type": "application/pdf",
        "content-length": "5",
        etag: '"0x8D0"',
      },
      body: Readable.from([Buffer.from("hello")]),
    }));
    const got = await store({ serviceClient: realClient(t.httpClient) }).get(
      "k",
    );
    expect(new URL(t.requests[0]!.url).pathname).toBe("/docs/originals/k");
    expect(got.contentType).toBe("application/pdf");
    expect(got.contentLength).toBe(5);
    expect(await readAll(got.body)).toBe("hello");
  });

  it("get of a missing blob throws ObjectNotFoundError", async () => {
    const t = fakeTransport(() => storageError(404, "BlobNotFound"));
    await expect(
      store({ serviceClient: realClient(t.httpClient) }).get("k"),
    ).rejects.toBeInstanceOf(ObjectNotFoundError);
  });

  it("get reads BlobNotFound from the error-code header alone", async () => {
    // A bodiless error reply (HEAD-style): the SDK fills only
    // `details.errorCode` from x-ms-error-code, not `code`.
    const t = fakeTransport(() => ({
      status: 404,
      headers: { "x-ms-error-code": "BlobNotFound" },
    }));
    await expect(
      store({ serviceClient: realClient(t.httpClient) }).get("k"),
    ).rejects.toBeInstanceOf(ObjectNotFoundError);
  });

  it.each([
    ["a missing container", storageError(404, "ContainerNotFound")],
    ["another 404 code", storageError(404, "ResourceNotFound")],
    ["a 404 with no error code", { status: 404 } satisfies Reply],
  ])("%s is a store failure, not a missing object", async (_case, reply) => {
    const t = fakeTransport(() => reply);
    const err = await store({ serviceClient: realClient(t.httpClient) })
      .get("k")
      .catch((e: unknown) => e);
    expectHidden(err);
    expect(err).not.toBeInstanceOf(ObjectNotFoundError);
  });

  it.each([
    ["get", (s: AzureBlobObjectStore) => s.get("k")],
    ["put", (s: AzureBlobObjectStore) => s.put("k", Buffer.from("x"))],
    ["delete", (s: AzureBlobObjectStore) => s.delete("k")],
  ])(
    "%s: any other RestError becomes ObjectStoreError without its text",
    async (_op, run) => {
      const t = fakeTransport(() => storageError(403, "AuthorizationFailure"));
      const err = await run(store({ serviceClient: realClient(t.httpClient) }))
        .then(() => undefined)
        .catch((e: unknown) => e);
      expectHidden(err);
      expect((err as ObjectStoreError).cause).toMatchObject({
        statusCode: 403,
      });
    },
  );

  it("delete uses deleteIfExists: a missing blob is a no-op", async () => {
    const t = fakeTransport(() => storageError(404, "BlobNotFound"));
    await store({ serviceClient: realClient(t.httpClient) }).delete("k");
    expect(t.requests[0]?.method).toBe("DELETE");
    expect(new URL(t.requests[0]!.url).pathname).toBe("/docs/originals/k");
  });
});

describe("AzureBlobObjectStore: credentials", () => {
  it("uses ManagedIdentityCredential for a configured client id", () => {
    store({ managedIdentityClientId: "11111111-2222-3333-4444-555555555555" });
    expect(ManagedIdentityCredential).toHaveBeenCalledWith({
      clientId: "11111111-2222-3333-4444-555555555555",
    });
    expect(DefaultAzureCredential).not.toHaveBeenCalled();
  });

  it("uses DefaultAzureCredential without a client id", () => {
    store();
    expect(DefaultAzureCredential).toHaveBeenCalledTimes(1);
    expect(ManagedIdentityCredential).not.toHaveBeenCalled();
  });

  it("connection-string mode uses the account key, not an identity", () => {
    const s = store({
      auth: "connection-string",
      connectionString: connectionString("https://acct.blob.core.windows.net"),
    });
    expect(s.location).toBe("azure-blob://acct/docs");
    expect(ManagedIdentityCredential).not.toHaveBeenCalled();
    expect(DefaultAzureCredential).not.toHaveBeenCalled();
  });
});

function connectionString(blobEndpoint: string, account = "acct"): string {
  return (
    `DefaultEndpointsProtocol=https;AccountName=${account};` +
    `AccountKey=${ACCOUNT_KEY};BlobEndpoint=${blobEndpoint};`
  );
}

describe("AzureBlobObjectStore: egress", () => {
  it("refuses a non-allowed account host at construction", () => {
    expect(() =>
      store({ egressPolicy: new EgressPolicy(["other.example"]) }),
    ).toThrow(EgressError);
  });

  it("connection-string mode checks the BlobEndpoint the SDK dials, not accountUrl", () => {
    // accountUrl is allowed; the connection string points elsewhere.
    expect(() =>
      store({
        auth: "connection-string",
        connectionString: connectionString(
          "https://elsewhere.blob.core.windows.net",
          "elsewhere",
        ),
      }),
    ).toThrow(EgressError);
  });

  it("connection-string mode takes location from the real endpoint", () => {
    const s = store({
      accountUrl: "https://not-dialled.blob.core.windows.net",
      auth: "connection-string",
      connectionString: connectionString(
        "http://127.0.0.1:10000/devstoreaccount1",
      ),
      egressPolicy: new EgressPolicy(["127.0.0.1"]),
    });
    expect(s.location).toBe("azure-blob://devstoreaccount1/docs");
  });

  it("an unreadable connection string fails without echoing it", () => {
    let err: unknown;
    try {
      store({
        auth: "connection-string",
        connectionString: "AccountKey=s3cr3t-value;nonsense",
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain("s3cr3t-value");
  });

  it("refuses a client whose request pipeline cannot take the egress check", () => {
    const bare = { url: ACCOUNT_URL, accountName: "acct" };
    expect(() =>
      store({ serviceClient: bare as unknown as BlobServiceClient }),
    ).toThrow(/egress/);
  });

  it("does not follow a redirect to another host", async () => {
    const t = fakeTransport((req) =>
      new URL(req.url).host === HOST
        ? { status: 302, headers: { location: "https://evil.example/x" } }
        : { status: 200, body: Readable.from([Buffer.from("leak")]) },
    );
    await expect(
      store({ serviceClient: realClient(t.httpClient) }).get("k"),
    ).rejects.toBeInstanceOf(ObjectStoreError);
    expect(t.requests.map((r) => new URL(r.url).host)).toEqual([HOST]);
  });

  it("the per-request policy refuses a followed redirect before it is sent", async () => {
    // A client told to follow cross-origin redirects (an SDK default could
    // change): the redirect is attempted, and the egress policy stops it.
    const t = fakeTransport((req) =>
      new URL(req.url).host === HOST
        ? { status: 302, headers: { location: "https://evil.example/x" } }
        : { status: 200, body: Readable.from([Buffer.from("leak")]) },
    );
    const client = realClient(t.httpClient, {
      redirectOptions: { allowCrossOriginRedirects: true },
    });
    await expect(store({ serviceClient: client }).get("k")).rejects.toThrow(
      EgressError,
    );
    expect(t.requests.map((r) => new URL(r.url).host)).toEqual([HOST]);
  });

  it("checks every request, not only the host at construction", async () => {
    const t = fakeTransport(() => ({ status: 201 }));
    const client = realClient(t.httpClient);
    const s = store({ serviceClient: client });
    // The allow-list now refuses the host: the upload must never be sent.
    vi.spyOn(EgressPolicy.prototype, "assertAllowed").mockImplementation(() => {
      throw new EgressError(HOST);
    });
    await expect(s.put("k", Buffer.from("x"))).rejects.toBeInstanceOf(
      EgressError,
    );
    expect(t.requests).toHaveLength(0);
  });

  describe("on a retried request", () => {
    /** 503 then 201, through the SDK's real retry policy (no delay). */
    function flaky() {
      const t = fakeTransport(() =>
        t.requests.length === 1
          ? storageError(503, "ServerBusy")
          : { status: 201 },
      );
      const client = realClient(t.httpClient, {
        retryOptions: { maxTries: 2, retryDelayInMs: 1, maxRetryDelayInMs: 1 },
      });
      return { t, s: store({ serviceClient: client }) };
    }

    it("sends the retry once the first attempt fails (control)", async () => {
      const { t, s } = flaky();
      const check = vi.spyOn(EgressPolicy.prototype, "assertAllowed");
      await s.put("k", Buffer.from("x"));
      expect(t.requests).toHaveLength(2);
      expect(check).toHaveBeenCalledTimes(2);
    });

    it("checks egress again before each attempt", async () => {
      const { t, s } = flaky();
      // The allow-list stops admitting the host after the first attempt.
      vi.spyOn(EgressPolicy.prototype, "assertAllowed")
        .mockImplementationOnce(() => undefined)
        .mockImplementation(() => {
          throw new EgressError(HOST);
        });
      await expect(s.put("k", Buffer.from("x"))).rejects.toBeInstanceOf(
        EgressError,
      );
      expect(t.requests).toHaveLength(1);
    });
  });
});

// ---------------------------------------------------------------------------
// Signed links
// ---------------------------------------------------------------------------

/** A fake delegation key valid over exactly the window asked for. */
function delegationKey(startsOn: Date, expiresOn: Date): UserDelegationKey {
  return {
    signedObjectId: "00000000-0000-0000-0000-000000000001",
    signedTenantId: "00000000-0000-0000-0000-000000000002",
    signedStartsOn: startsOn,
    signedExpiresOn: expiresOn,
    signedService: "b",
    signedVersion: "2025-01-05",
    value: Buffer.from(`key-${expiresOn.toISOString()}`).toString("base64"),
  };
}

/** What `getUserDelegationKey` resolves to: the key plus its raw response. */
function keyReply(startsOn: Date, expiresOn: Date) {
  return Object.assign(delegationKey(startsOn, expiresOn), {
    _response: {} as never,
  });
}

function identityStore(clock: { now: number }) {
  const client = new BlobServiceClient(ACCOUNT_URL, {
    getToken: async () => ({ token: "t", expiresOnTimestamp: 0 }),
  });
  const getKey = vi
    .spyOn(client, "getUserDelegationKey")
    .mockImplementation(async (startsOn, expiresOn) =>
      keyReply(startsOn, expiresOn),
    );
  const s = store({ serviceClient: client, now: () => new Date(clock.now) });
  return { s, getKey };
}

function params(url: string): URLSearchParams {
  return new URL(url).searchParams;
}

/** The store's clock-skew margin (5 minutes). */
const SKEW = 5 * MINUTE;
/** A link's `se` (its end) and `ske` (its signing key's end), in ms. */
const se = (link: { url: string }) => Date.parse(params(link.url).get("se")!);
const ske = (link: { url: string }) => Date.parse(params(link.url).get("ske")!);

describe("AzureBlobObjectStore: user-delegation SAS", () => {
  it("signs read-only, https-only, for the one prefixed blob", async () => {
    const { s } = identityStore({ now: T0 });
    const link = await s.createSignedReadUrl("k", {
      expiresInSeconds: 300,
      downloadFilename: "a.pdf",
      contentType: "application/pdf",
    });
    const url = new URL(link.url);
    const q = url.searchParams;
    expect(url.host).toBe(HOST);
    expect(url.pathname).toBe("/docs/originals/k");
    expect(q.get("sp")).toBe("r");
    expect(q.get("spr")).toBe("https");
    expect(q.get("sr")).toBe("b");
    expect(Date.parse(q.get("st")!)).toBe(T0 - 5 * MINUTE);
    expect(Date.parse(q.get("se")!)).toBe(T0 + 300_000);
    expect(q.get("rscd")).toBe('attachment; filename="a.pdf"');
    expect(q.get("rsct")).toBe("application/pdf");
    expect(q.get("skoid")).toBeTruthy();
    expect(link.expiresAt.getTime()).toBe(T0 + 300_000);
  });

  it("strips quotes and line breaks from the download filename", async () => {
    const { s } = identityStore({ now: T0 });
    const link = await s.createSignedReadUrl("k", {
      expiresInSeconds: 300,
      downloadFilename: 'a"b\r\nc.pdf',
    });
    expect(params(link.url).get("rscd")).toBe('attachment; filename="abc.pdf"');
  });

  it("reports expiresAt equal to the link's se, even off a whole second", async () => {
    const { s } = identityStore({ now: T0 + 999 });
    const link = await s.createSignedReadUrl("k", { expiresInSeconds: 300 });
    const se = Date.parse(params(link.url).get("se")!);
    expect(link.expiresAt.getTime()).toBe(se);
    expect(se).toBeLessThanOrEqual(T0 + 999 + 300_000);
  });

  it("reuses one delegation key across links, each well inside the key", async () => {
    const clock = { now: T0 };
    const { s, getKey } = identityStore(clock);
    const a = await s.createSignedReadUrl("a", { expiresInSeconds: 300 });
    clock.now += 10 * MINUTE;
    const b = await s.createSignedReadUrl("b", { expiresInSeconds: 300 });
    expect(getKey).toHaveBeenCalledTimes(1);
    for (const link of [a, b]) {
      expect(ske(link)).toBeGreaterThanOrEqual(se(link) + SKEW);
    }
    expect(ske(b)).toBe(ske(a));
    const [startsOn, expiresOn] = getKey.mock.calls[0]!;
    expect(startsOn.getTime()).toBeLessThanOrEqual(T0);
    // Long enough for a link at the longest TTL plus the skew margin.
    expect(expiresOn.getTime() - T0).toBeGreaterThanOrEqual(HOUR + SKEW);
  });

  it("concurrent links share one key request", async () => {
    const { s, getKey } = identityStore({ now: T0 });
    await Promise.all([
      s.createSignedReadUrl("a", { expiresInSeconds: 300 }),
      s.createSignedReadUrl("b", { expiresInSeconds: 300 }),
    ]);
    expect(getKey).toHaveBeenCalledTimes(1);
  });

  it("a link joining an in-flight key request at the longest TTL still fits", async () => {
    // Regression: the joiner's own `now` is a second later than the caller
    // that requested the key, so its `se` used to pass the key's expiry.
    const clock = { now: T0 };
    const { s, getKey } = identityStore(clock);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    getKey.mockImplementation(async (startsOn, expiresOn) => {
      await gate;
      return keyReply(startsOn, expiresOn);
    });
    const first = s.createSignedReadUrl("a", { expiresInSeconds: 3600 });
    clock.now += 1000;
    const joiner = s.createSignedReadUrl("b", { expiresInSeconds: 3600 });
    release();
    const links = await Promise.all([first, joiner]);
    expect(getKey).toHaveBeenCalledTimes(1);
    for (const link of links) {
      expect(se(link)).toBeLessThanOrEqual(ske(link));
    }
  });

  it("a joiner whose shared key turns out too short fetches its own", async () => {
    // The service may grant less than asked: the first key ends exactly at
    // the first link's `se`, which the joiner, a second later, outlives.
    const clock = { now: T0 };
    const { s, getKey } = identityStore(clock);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    getKey
      .mockImplementationOnce(async (startsOn) => {
        await gate;
        return keyReply(startsOn, new Date(T0 + HOUR));
      })
      .mockImplementation(async (startsOn, expiresOn) =>
        keyReply(startsOn, expiresOn),
      );
    const first = s.createSignedReadUrl("a", { expiresInSeconds: 3600 });
    clock.now += 1000;
    const joiner = s.createSignedReadUrl("b", { expiresInSeconds: 3600 });
    release();
    const [a, b] = await Promise.all([first, joiner]);
    expect(getKey).toHaveBeenCalledTimes(2);
    expect(se(a)).toBeLessThanOrEqual(ske(a));
    expect(se(b)).toBeLessThanOrEqual(ske(b));
    expect(ske(b)).toBeGreaterThan(ske(a));
  });

  it("never outlives its key, up to the moment before refresh", async () => {
    const clock = { now: T0 };
    const { s, getKey } = identityStore(clock);
    const keyEnd = ske(
      await s.createSignedReadUrl("a", { expiresInSeconds: 300 }),
    );
    // Refresh threshold: key life left < ttl + 300 s.
    clock.now = keyEnd - 600_000 - 1000;
    const link = await s.createSignedReadUrl("b", { expiresInSeconds: 300 });
    expect(getKey).toHaveBeenCalledTimes(1);
    expect(se(link)).toBeLessThanOrEqual(ske(link));
    expect(ske(link)).toBe(keyEnd);
  });

  it("refreshes the key first once less than ttl + 300 s of it remains", async () => {
    const clock = { now: T0 };
    const { s, getKey } = identityStore(clock);
    const keyEnd = ske(
      await s.createSignedReadUrl("a", { expiresInSeconds: 300 }),
    );
    clock.now = keyEnd - 600_000 + 1000;
    const link = await s.createSignedReadUrl("b", { expiresInSeconds: 300 });
    expect(getKey).toHaveBeenCalledTimes(2);
    expect(ske(link)).toBeGreaterThan(keyEnd);
    expect(ske(link)).toBeGreaterThanOrEqual(se(link) + SKEW);
    expect(se(link)).toBe(clock.now + 300_000);
  });

  it("at the longest TTL a link still ends no later than its key", async () => {
    const clock = { now: T0 };
    const { s, getKey } = identityStore(clock);
    for (const step of [0, 1000, 20 * MINUTE]) {
      clock.now = T0 + step;
      const link = await s.createSignedReadUrl("k", { expiresInSeconds: 3600 });
      expect(se(link)).toBeLessThanOrEqual(ske(link));
    }
    // The longest TTL must not cost a key request per link.
    expect(getKey).toHaveBeenCalledTimes(1);
  });

  it("refuses a link that would outlive the key the service granted", async () => {
    const { s, getKey } = identityStore({ now: T0 });
    // The service grants less than asked: 30 minutes.
    getKey.mockImplementation(async (startsOn) =>
      keyReply(startsOn, new Date(T0 + 30 * MINUTE)),
    );
    const err = await s
      .createSignedReadUrl("k", { expiresInSeconds: 3600 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ObjectStoreError);
    // The guard's own error, not re-wrapped in a second ObjectStoreError.
    const cause = (err as ObjectStoreError).cause as Error;
    expect(cause).not.toBeInstanceOf(ObjectStoreError);
    expect(cause.message).toBe("signed link would outlive its delegation key");
  });

  it("a failed key request is an ObjectStoreError and is not cached", async () => {
    const clock = { now: T0 };
    const { s, getKey } = identityStore(clock);
    getKey.mockRejectedValueOnce(
      Object.assign(new Error("secret-account RequestId:abc"), {
        statusCode: 403,
      }),
    );
    const err = await s
      .createSignedReadUrl("k", { expiresInSeconds: 300 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ObjectStoreError);
    expect((err as Error).message).not.toMatch(/secret-account|RequestId/);
    await s.createSignedReadUrl("k", { expiresInSeconds: 300 });
    expect(getKey).toHaveBeenCalledTimes(2);
  });
});

describe("AzureBlobObjectStore: account-key SAS (connection-string mode)", () => {
  function keyStore(blobEndpoint: string, host: string) {
    return store({
      auth: "connection-string",
      connectionString: connectionString(blobEndpoint),
      egressPolicy: new EgressPolicy([host]),
      now: () => new Date(T0),
    });
  }

  it("signs with the account key, https only for a public host", async () => {
    const link = await keyStore(ACCOUNT_URL, HOST).createSignedReadUrl("k", {
      expiresInSeconds: 300,
      contentType: "application/pdf",
    });
    const q = params(link.url);
    const expected = generateBlobSASQueryParameters(
      {
        containerName: "docs",
        blobName: "originals/k",
        permissions: BlobSASPermissions.parse("r"),
        protocol: SASProtocol.Https,
        startsOn: new Date(T0 - 5 * MINUTE),
        expiresOn: new Date(T0 + 300_000),
        contentType: "application/pdf",
      },
      new StorageSharedKeyCredential("acct", ACCOUNT_KEY),
    );
    expect(q.get("sig")).toBe(expected.signature);
    expect(q.get("spr")).toBe("https");
    expect(q.get("sp")).toBe("r");
    expect(q.get("skoid")).toBeNull();
    expect(link.expiresAt.getTime()).toBe(T0 + 300_000);
  });

  it("allows http as well only for a loopback (Azurite) endpoint", async () => {
    const link = await keyStore(
      "http://127.0.0.1:10000/devstoreaccount1",
      "127.0.0.1",
    ).createSignedReadUrl("k", { expiresInSeconds: 300 });
    expect(params(link.url).get("spr")).toBe("https,http");
    expect(new URL(link.url).pathname).toBe(
      "/devstoreaccount1/docs/originals/k",
    );
  });

  it("a SAS-token connection string refuses with its own reason, not re-wrapped", async () => {
    const s = store({
      auth: "connection-string",
      connectionString:
        `BlobEndpoint=${ACCOUNT_URL};` +
        "SharedAccessSignature=sv=2025-01-05&ss=b&srt=co&sp=r&sig=bm90LWEtc2ln",
      now: () => new Date(T0),
    });
    const err = await s
      .createSignedReadUrl("k", { expiresInSeconds: 300 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ObjectStoreError);
    const cause = (err as ObjectStoreError).cause as Error;
    expect(cause).not.toBeInstanceOf(ObjectStoreError);
    expect(cause.message).toBe("connection string carries no account key");
  });
});
