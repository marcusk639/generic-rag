import { describe, expect, it } from "vitest";
import {
  EgressError,
  EgressPolicy,
  ObjectStoreConfigSchema,
  type ObjectStoreConfig,
} from "@rag/core";
import { AzureBlobObjectStore } from "./azure-blob-object-store.js";
import { createObjectStore } from "./factory.js";
import { S3ObjectStore } from "./s3-object-store.js";

function s3(extra: Record<string, unknown> = {}): ObjectStoreConfig {
  return ObjectStoreConfigSchema.parse({
    provider: "s3",
    bucket: "b",
    endpoint: "https://minio.test:9000",
    accessKeyId: "AKIDTEST",
    secretAccessKey: "secret",
    signedUrls: {},
    ...extra,
  });
}

describe("createObjectStore", () => {
  const allowMinio = { egressPolicy: new EgressPolicy(["minio.test"]) };

  it("returns null when storage is disabled", () => {
    const cfg = ObjectStoreConfigSchema.parse({
      provider: "none",
      signedUrls: {},
    });
    expect(createObjectStore(cfg, allowMinio)).toBeNull();
  });

  it("builds an S3 store labelled with its bucket", () => {
    const store = createObjectStore(s3(), allowMinio);
    expect(store).toBeInstanceOf(S3ObjectStore);
    expect(store?.location).toBe("s3://b");
  });

  it("refuses at construction an S3 endpoint host the policy does not allow", () => {
    expect(() =>
      createObjectStore(s3(), { egressPolicy: new EgressPolicy([]) }),
    ).toThrow(EgressError);
    expect(() =>
      createObjectStore(s3(), {
        egressPolicy: new EgressPolicy(["s3.us-east-1.amazonaws.com"]),
      }),
    ).toThrow(EgressError);
  });

  it("checks the AWS host the client will dial when no endpoint is set", () => {
    const aws = (forcePathStyle: boolean) =>
      s3({
        bucket: "docs",
        endpoint: undefined,
        region: "eu-west-1",
        forcePathStyle,
      });
    const pathHost = new EgressPolicy(["s3.eu-west-1.amazonaws.com"]);
    const vhost = new EgressPolicy(["docs.s3.eu-west-1.amazonaws.com"]);

    expect(
      createObjectStore(aws(true), { egressPolicy: pathHost }),
    ).toBeTruthy();
    expect(() => createObjectStore(aws(true), { egressPolicy: vhost })).toThrow(
      EgressError,
    );
    expect(createObjectStore(aws(false), { egressPolicy: vhost })).toBeTruthy();
    expect(() =>
      createObjectStore(aws(false), { egressPolicy: pathHost }),
    ).toThrow(EgressError);
  });

  function azure(extra: Record<string, unknown> = {}): ObjectStoreConfig {
    return ObjectStoreConfigSchema.parse({
      provider: "azure-blob",
      accountUrl: "https://acct.blob.core.windows.net",
      container: "c",
      keyPrefix: "originals/",
      signedUrls: {},
      ...extra,
    });
  }

  it("builds an azure-blob store (managed identity) behind the egress check", () => {
    const store = createObjectStore(azure(), {
      egressPolicy: new EgressPolicy(["acct.blob.core.windows.net"]),
    });
    expect(store).toBeInstanceOf(AzureBlobObjectStore);
    expect(store?.location).toBe("azure-blob://acct/c");
    expect(store?.createSignedReadUrl).toBeTypeOf("function");
  });

  it("builds an azure-blob store from a connection string's endpoint", () => {
    const store = createObjectStore(
      azure({
        auth: "connection-string",
        connectionString:
          "DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;" +
          "AccountKey=bm90LWEtcmVhbC1rZXk=;" +
          "BlobEndpoint=http://127.0.0.1:10000/devstoreaccount1;",
      }),
      { egressPolicy: new EgressPolicy(["127.0.0.1"]) },
    );
    expect(store?.location).toBe("azure-blob://devstoreaccount1/c");
  });

  it("refuses an azure-blob account host missing from the allow-list", () => {
    expect(() =>
      createObjectStore(azure(), {
        egressPolicy: new EgressPolicy(["minio.test"]),
      }),
    ).toThrow(EgressError);
  });
});
