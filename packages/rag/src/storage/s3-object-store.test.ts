import { Readable } from "node:stream";
import {
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from "@aws-sdk/client-s3";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EgressError,
  EgressPolicy,
  ObjectNotFoundError,
  ObjectStoreError,
} from "@rag/core";
import { S3ObjectStore, type S3ObjectStoreOptions } from "./s3-object-store.js";

const HOST = "minio.test";

function store(extra: Partial<S3ObjectStoreOptions> = {}): S3ObjectStore {
  return new S3ObjectStore({
    bucket: "docs",
    region: "us-east-1",
    endpoint: `https://${HOST}:9000`,
    accessKeyId: "AKIDTEST",
    secretAccessKey: "secret",
    forcePathStyle: true,
    keyPrefix: "originals/",
    egressPolicy: new EgressPolicy([HOST]),
    ...extra,
  });
}

/** The store's private SDK client, to drive its real middleware stack. */
function clientOf(s: S3ObjectStore): S3Client {
  return (s as unknown as { client: S3Client }).client;
}

/** Thrown by the capture middleware so no request ever reaches the network. */
class Stop extends Error {}

/**
 * Record the hostname each request would be sent to, then stop it at the
 * deserialize step: after every finalizeRequest middleware, before the wire.
 */
function captureHosts(client: S3Client): string[] {
  const hosts: string[] = [];
  client.middlewareStack.add(
    () => async (args) => {
      hosts.push((args.request as { hostname: string }).hostname);
      throw new Stop();
    },
    { step: "deserialize", priority: "high", name: "testCapture" },
  );
  return hosts;
}

function s3Error(name: string, status: number, message: string): Error {
  return new S3ServiceException({
    name,
    $fault: status >= 500 ? "server" : "client",
    $metadata: { httpStatusCode: status },
    message,
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("S3ObjectStore errors", () => {
  it("maps NoSuchKey to ObjectNotFoundError", async () => {
    vi.spyOn(S3Client.prototype, "send").mockRejectedValue(
      s3Error("NoSuchKey", 404, "The specified key does not exist."),
    );
    await expect(store().get("k")).rejects.toBeInstanceOf(ObjectNotFoundError);
  });

  it("maps any HTTP 404 to ObjectNotFoundError", async () => {
    const err = Object.assign(new Error("not here"), {
      name: "NotFound",
      $metadata: { httpStatusCode: 404 },
    });
    vi.spyOn(S3Client.prototype, "send").mockRejectedValue(err);
    await expect(store().get("k")).rejects.toBeInstanceOf(ObjectNotFoundError);
  });

  it("a missing bucket is a store failure, not a missing object", async () => {
    // AWS answers 404 for a missing bucket too: that is misconfiguration or an
    // outage, and must never read as "this one object is gone".
    const original = s3Error(
      "NoSuchBucket",
      404,
      "The specified bucket does not exist",
    );
    vi.spyOn(S3Client.prototype, "send").mockRejectedValue(original);
    const err = await store()
      .get("k")
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ObjectStoreError);
    expect(err).not.toBeInstanceOf(ObjectNotFoundError);
    expect((err as ObjectStoreError).cause).toBe(original);
  });

  it("wraps every other get failure without leaking the provider message", async () => {
    const original = s3Error(
      "InternalError",
      500,
      "We encountered an internal error. RequestId: 4442587FB7D0A2F9 bucket docs",
    );
    vi.spyOn(S3Client.prototype, "send").mockRejectedValue(original);
    const err = await store()
      .get("k")
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ObjectStoreError);
    expect((err as Error).message).not.toContain("internal error");
    expect((err as Error).message).not.toContain("4442587FB7D0A2F9");
    expect((err as ObjectStoreError).cause).toBe(original);
  });

  it("wraps a network error from get", async () => {
    vi.spyOn(S3Client.prototype, "send").mockRejectedValue(
      Object.assign(new Error("connect ECONNREFUSED 10.0.0.5:9000"), {
        code: "ECONNREFUSED",
      }),
    );
    const err = await store()
      .get("k")
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ObjectStoreError);
    expect((err as Error).message).not.toContain("10.0.0.5");
  });

  it("treats a response without a body as a store error that names no key", async () => {
    vi.spyOn(S3Client.prototype, "send").mockResolvedValue({} as never);
    const err = await store()
      .get("secret-key")
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ObjectStoreError);
    expect((err as Error).message).not.toContain("secret-key");
  });

  it("wraps put and delete failures without leaking the provider message", async () => {
    vi.spyOn(S3Client.prototype, "send").mockRejectedValue(
      s3Error("AccessDenied", 403, "Access Denied for arn:aws:s3:::docs"),
    );
    for (const call of [
      () => store().put("k", Buffer.from("x"), "text/plain"),
      () => store().delete("k"),
    ]) {
      const err = await call().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ObjectStoreError);
      expect((err as Error).message).not.toContain("arn:aws");
    }
  });

  it("lets an egress refusal through unchanged", async () => {
    vi.spyOn(S3Client.prototype, "send").mockRejectedValue(
      new EgressError("evil.example"),
    );
    await expect(store().get("k")).rejects.toBeInstanceOf(EgressError);
  });

  it("reads back the prefixed key with its content metadata", async () => {
    const body = Readable.from(["hi"]);
    const send = vi.spyOn(S3Client.prototype, "send").mockResolvedValue({
      Body: body,
      ContentType: "text/plain",
      ContentLength: 2,
    } as never);
    const res = await store().get("k");
    expect(res).toEqual({
      body,
      contentType: "text/plain",
      contentLength: 2,
    });
    const cmd = send.mock.calls[0]![0] as GetObjectCommand;
    expect(cmd.input).toEqual({ Bucket: "docs", Key: "originals/k" });
  });
});

describe("S3ObjectStore egress", () => {
  it("refuses at construction an endpoint host the policy does not allow", () => {
    expect(() =>
      store({ egressPolicy: new EgressPolicy(["other.test"]) }),
    ).toThrow(EgressError);
  });

  it("checks the virtual-hosted host for a custom endpoint without path style", () => {
    expect(() => store({ forcePathStyle: false })).toThrow(EgressError);
    expect(
      store({
        forcePathStyle: false,
        egressPolicy: new EgressPolicy([`docs.${HOST}`]),
      }),
    ).toBeInstanceOf(S3ObjectStore);
  });

  it("checks at construction the host every request is then sent to", async () => {
    const cases: Array<[Partial<S3ObjectStoreOptions>, string]> = [
      [{}, HOST],
      [
        {
          forcePathStyle: false,
          egressPolicy: new EgressPolicy([`docs.${HOST}`]),
        },
        `docs.${HOST}`,
      ],
      [
        {
          endpoint: undefined,
          region: "eu-west-1",
          egressPolicy: new EgressPolicy(["s3.eu-west-1.amazonaws.com"]),
        },
        "s3.eu-west-1.amazonaws.com",
      ],
      [
        {
          endpoint: undefined,
          region: "eu-west-1",
          forcePathStyle: false,
          egressPolicy: new EgressPolicy(["docs.s3.eu-west-1.amazonaws.com"]),
        },
        "docs.s3.eu-west-1.amazonaws.com",
      ],
      // The default region gets a regional host too, not the legacy global one.
      [
        {
          endpoint: undefined,
          egressPolicy: new EgressPolicy(["s3.us-east-1.amazonaws.com"]),
        },
        "s3.us-east-1.amazonaws.com",
      ],
      // Not a valid DNS label (too short): the SDK falls back to path style.
      [{ bucket: "b", forcePathStyle: false }, HOST],
    ];
    for (const [opts, host] of cases) {
      const s = store(opts);
      const hosts = captureHosts(clientOf(s));
      await expect(
        clientOf(s).send(
          new GetObjectCommand({ Bucket: opts.bucket ?? "docs", Key: "k" }),
        ),
      ).rejects.toBeInstanceOf(Stop);
      expect(hosts).toEqual([host]);
    }
  });

  it("refuses before sending a request whose final host is not allowed", async () => {
    const s = store();
    const client = clientOf(s);
    // Redirect the request after the endpoint is resolved, as a hostile
    // endpoint rule or redirect would.
    client.middlewareStack.add(
      (next) => async (args) => {
        (args.request as { hostname: string }).hostname = "evil.example";
        return next(args);
      },
      { step: "build", name: "testRedirect" },
    );
    const hosts = captureHosts(client);
    await expect(
      client.send(
        new PutObjectCommand({
          Bucket: "docs",
          Key: "k",
          Body: "secret bytes",
        }),
      ),
    ).rejects.toBeInstanceOf(EgressError);
    expect(hosts).toEqual([]);
  });

  describe("on a retried request", () => {
    /**
     * Swap the client's HTTP handler for one that answers 503, then 200, so
     * the SDK's real retry and egress middleware both run.
     */
    function flakyHandler(client: S3Client): string[] {
      const sent: string[] = [];
      const statuses = [503, 200];
      (client.config as { requestHandler: unknown }).requestHandler = {
        handle: async (req: { hostname: string }) => {
          sent.push(req.hostname);
          const statusCode = statuses.shift() ?? 200;
          return {
            response: { statusCode, headers: {}, body: Readable.from([]) },
          };
        },
      };
      return sent;
    }

    it("sends the retry once the first attempt fails (control)", async () => {
      const s = store();
      const sent = flakyHandler(clientOf(s));
      const check = vi.spyOn(EgressPolicy.prototype, "assertAllowed");
      await s.put("k", Buffer.from("x"));
      expect(sent).toEqual([HOST, HOST]);
      expect(check).toHaveBeenCalledTimes(2);
    });

    it("checks egress again before each attempt", async () => {
      const s = store();
      const sent = flakyHandler(clientOf(s));
      // The allow-list stops admitting the host after the first attempt.
      vi.spyOn(EgressPolicy.prototype, "assertAllowed")
        .mockImplementationOnce(() => undefined)
        .mockImplementation(() => {
          throw new EgressError(HOST);
        });
      await expect(s.put("k", Buffer.from("x"))).rejects.toBeInstanceOf(
        EgressError,
      );
      expect(sent).toEqual([HOST]);
    });
  });
});

describe("S3ObjectStore.createSignedReadUrl", () => {
  it("presigns a GET for the prefixed key with expiry, disposition and type", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-13T10:00:00Z"));
    const send = vi.spyOn(S3Client.prototype, "send");

    const { url, expiresAt } = await store().createSignedReadUrl("k", {
      expiresInSeconds: 300,
      downloadFilename: "a.pdf",
      contentType: "application/pdf",
    });

    const parsed = new URL(url);
    expect(parsed.hostname).toBe(HOST);
    expect(parsed.pathname.endsWith("/originals/k")).toBe(true);
    expect(parsed.searchParams.get("X-Amz-Expires")).toBe("300");
    expect(parsed.searchParams.get("response-content-disposition")).toContain(
      'attachment; filename="a.pdf"',
    );
    expect(parsed.searchParams.get("response-content-type")).toBe(
      "application/pdf",
    );
    expect(expiresAt.toISOString()).toBe("2026-12-13T10:05:00.000Z");
    // Presigning is local: nothing is sent.
    expect(send).not.toHaveBeenCalled();
  });

  it("reports expiresAt exactly as signed, even off a whole second", async () => {
    // SigV4 dates carry whole seconds: the link expires at X-Amz-Date +
    // X-Amz-Expires, so expiresAt must be derived from that same instant.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-13T10:00:00.750Z"));
    const { url, expiresAt } = await store().createSignedReadUrl("k", {
      expiresInSeconds: 300,
    });
    const params = new URL(url).searchParams;
    expect(params.get("X-Amz-Date")).toBe("20261213T100000Z");
    expect(params.get("X-Amz-Expires")).toBe("300");
    expect(expiresAt.toISOString()).toBe("2026-12-13T10:05:00.000Z");
  });

  it("keeps a hostile filename from breaking out of the disposition value", async () => {
    const { url } = await store().createSignedReadUrl("k", {
      expiresInSeconds: 60,
      downloadFilename: 'a"\r\nX-Evil: 1.pdf',
    });
    const disposition = new URL(url).searchParams.get(
      "response-content-disposition",
    );
    expect(disposition).not.toMatch(/[\r\n]/);
    expect(disposition).toMatch(/^attachment; filename="[^"]*"$/);
  });

  it("omits the overrides when no filename or type is given", async () => {
    const { url } = await store().createSignedReadUrl("k", {
      expiresInSeconds: 60,
    });
    const params = new URL(url).searchParams;
    expect(params.has("response-content-disposition")).toBe(false);
    expect(params.has("response-content-type")).toBe(false);
  });
});
