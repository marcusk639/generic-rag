import { BlobServiceClient } from "@azure/storage-blob";
import { describe, expect, it } from "vitest";
import { blobEndpointOf } from "@rag/core";

/**
 * Drift guard between the startup gate in @rag/core (`blobEndpointOf`, which
 * decides whether a connection string's endpoint is loopback) and the
 * installed Azure SDK (which decides where requests actually go). If an SDK
 * upgrade changes how `fromConnectionString` reads the endpoint, these fail
 * before the gate can approve one host while the SDK dials another.
 */

// A placeholder key: the SDK only base64-decodes it, nothing is signed here.
const KEY = "AccountKey=bm90LWEtcmVhbC1rZXk=";

const ACCEPTED: Array<[string, string]> = [
  [
    "canonical Azurite",
    "DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;" +
      `${KEY};BlobEndpoint=http://127.0.0.1:10000/devstoreaccount1;`,
  ],
  [
    "an https BlobEndpoint",
    `DefaultEndpointsProtocol=https;AccountName=acct;${KEY};` +
      "BlobEndpoint=https://acct.blob.core.windows.net/;",
  ],
  [
    "BlobEndpoint not first",
    "BlobEndpoint=https://first.blob.core.windows.net;AccountName=acct;" +
      `${KEY};DefaultEndpointsProtocol=https`,
  ],
  [
    "BlobEndpoint in the middle, padded with spaces",
    `DefaultEndpointsProtocol=http;AccountName=acct; BlobEndpoint=http://localhost:10000/acct ;${KEY}`,
  ],
  [
    "a BlobEndpoint on another port and path",
    `DefaultEndpointsProtocol=http;AccountName=acct;${KEY};BlobEndpoint=http://[::1]:10500/acct/;`,
  ],
];

function sdkHost(connectionString: string): string {
  return new URL(BlobServiceClient.fromConnectionString(connectionString).url)
    .host;
}

describe("connection-string endpoint: startup gate vs installed SDK", () => {
  it.each(ACCEPTED)(
    "%s: the gate checks the host the SDK dials",
    (_label, connectionString) => {
      const gate = blobEndpointOf(connectionString);
      if ("error" in gate || gate.endpoint === undefined) {
        throw new Error("the gate should accept this BlobEndpoint");
      }
      expect(new URL(gate.endpoint).host).toBe(sdkHost(connectionString));
    },
  );

  it("without a BlobEndpoint the gate reports none and the SDK derives a public host", () => {
    const connectionString =
      `DefaultEndpointsProtocol=https;AccountName=acct;${KEY};` +
      "EndpointSuffix=core.windows.net";
    expect(blobEndpointOf(connectionString)).toEqual({ endpoint: undefined });
    // Not loopback, so the production gate refuses it (no endpoint to vouch for).
    expect(sdkHost(connectionString)).toBe("acct.blob.core.windows.net");
  });

  it("refuses a spelling the SDK would read differently", () => {
    // The SDK's prefix match is case-sensitive: it ignores this element and
    // derives a public host from AccountName, so the gate must not accept it.
    const connectionString =
      `DefaultEndpointsProtocol=http;AccountName=acct;${KEY};` +
      "EndpointSuffix=core.windows.net;blobendpoint=http://127.0.0.1:10000/acct";
    expect(blobEndpointOf(connectionString)).toHaveProperty("error");
    expect(sdkHost(connectionString)).not.toBe("127.0.0.1:10000");
  });
});
