import { describe, expect, it, vi } from "vitest";
import { EgressPolicy } from "@rag/core";

// Records the options the store hands the real BlobServiceClient.
const ctorOptions = vi.hoisted(() => [] as unknown[]);
vi.mock("@azure/storage-blob", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@azure/storage-blob")>();
  class RecordingBlobServiceClient extends actual.BlobServiceClient {
    constructor(
      ...args: ConstructorParameters<typeof actual.BlobServiceClient>
    ) {
      super(...args);
      ctorOptions.push(args[2]);
    }
  }
  return { ...actual, BlobServiceClient: RecordingBlobServiceClient };
});
vi.mock("@azure/identity", () => {
  const credential = function (this: object) {
    return { getToken: async () => ({ token: "t", expiresOnTimestamp: 0 }) };
  };
  return {
    ManagedIdentityCredential: vi.fn(credential),
    DefaultAzureCredential: vi.fn(credential),
  };
});

const { AzureBlobObjectStore } = await import("./azure-blob-object-store.js");
const { createObjectStore } = await import("./factory.js");
const { ObjectStoreConfigSchema } = await import("@rag/core");

describe("createObjectStore — cloud profile", () => {
  it("hands the blob store the storage scope of the deployment's Azure cloud", () => {
    ctorOptions.length = 0;
    createObjectStore(
      ObjectStoreConfigSchema.parse({
        provider: "azure-blob",
        accountUrl: "https://acct.blob.core.usgovcloudapi.net",
        container: "docs",
        auth: "managed-identity",
        managedIdentityClientId: "mi",
        signedUrls: {},
      }),
      {
        egressPolicy: new EgressPolicy(["acct.blob.core.usgovcloudapi.net"]),
        azureCloud: "usgovernment",
      },
    );
    expect(ctorOptions).toEqual([
      expect.objectContaining({
        // storage.azure.com is the storage resource ID in every cloud.
        audience: "https://storage.azure.com/.default",
      }),
    ]);
  });
});

describe("AzureBlobObjectStore — cloud profile", () => {
  it("blob store passes its configured storage scope to the client", () => {
    ctorOptions.length = 0;
    new AzureBlobObjectStore({
      accountUrl: "https://acct.blob.core.usgovcloudapi.net",
      container: "docs",
      auth: "managed-identity",
      managedIdentityClientId: "mi",
      keyPrefix: "originals/",
      egressPolicy: new EgressPolicy(["acct.blob.core.usgovcloudapi.net"]),
      storageScope: "https://storage.example.test/.default",
    });
    expect(ctorOptions).toEqual([
      expect.objectContaining({
        audience: "https://storage.example.test/.default",
      }),
    ]);
  });
});
