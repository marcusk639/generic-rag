import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";

const BASE_ENV = {
  DATABASE_URL: "postgres://u:p@localhost:5432/db",
  // Pinned: the default (azure-openai) needs AZURE_OPENAI_* vars these tests
  // are not about.
  EMBEDDING_PROVIDER: "gemini",
  API_TOKENS: "tok1",
} as NodeJS.ProcessEnv;

const AZURE_ENV = {
  ...BASE_ENV,
  OBJECT_STORE_PROVIDER: "azure-blob",
  OBJECT_STORE_AZURE_ACCOUNT_URL: "https://acct.blob.core.windows.net",
  OBJECT_STORE_AZURE_CONTAINER: "originals",
} as NodeJS.ProcessEnv;

const AZURITE_CONNECTION_STRING =
  "DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;" +
  "AccountKey=not-a-real-key;" +
  "BlobEndpoint=http://127.0.0.1:10000/devstoreaccount1;";

const PRODUCTION = {
  NODE_ENV: "production",
  PARSER_SECRET: "shared-secret",
} as NodeJS.ProcessEnv;

describe("objectStore config — none", () => {
  it("defaults to provider none with signed links off and a 300s TTL", () => {
    const cfg = loadConfig({ ...BASE_ENV });
    expect(cfg.objectStore).toEqual({
      provider: "none",
      signedUrls: { enabled: false, ttlSeconds: 300 },
    });
  });

  it("refuses OBJECT_STORE_SIGNED_URLS=true with provider none", () => {
    expect(() =>
      loadConfig({ ...BASE_ENV, OBJECT_STORE_SIGNED_URLS: "true" }),
    ).toThrow(/OBJECT_STORE_SIGNED_URLS/);
  });

  it("refuses an unknown provider, naming OBJECT_STORE_PROVIDER", () => {
    expect(() =>
      loadConfig({ ...BASE_ENV, OBJECT_STORE_PROVIDER: "gcs" }),
    ).toThrow(/OBJECT_STORE_PROVIDER/);
  });
});

describe("objectStore config — s3", () => {
  it("parses today's S3 env names to the same values as before", () => {
    const cfg = loadConfig({
      ...BASE_ENV,
      OBJECT_STORE_PROVIDER: "s3",
      OBJECT_STORE_BUCKET: "docs",
      OBJECT_STORE_ENDPOINT: "http://minio:9000",
      OBJECT_STORE_REGION: "eu-west-1",
      OBJECT_STORE_ACCESS_KEY_ID: "AKIDEXAMPLE",
      OBJECT_STORE_SECRET_ACCESS_KEY: "secret-example",
      OBJECT_STORE_FORCE_PATH_STYLE: "false",
      OBJECT_STORE_KEY_PREFIX: "originals/",
    });
    expect(cfg.objectStore).toEqual({
      provider: "s3",
      bucket: "docs",
      endpoint: "http://minio:9000",
      region: "eu-west-1",
      accessKeyId: "AKIDEXAMPLE",
      secretAccessKey: "secret-example",
      forcePathStyle: false,
      keyPrefix: "originals/",
      signedUrls: { enabled: false, ttlSeconds: 300 },
    });
  });

  it("applies the S3 defaults (region, path style, prefix)", () => {
    const cfg = loadConfig({
      ...BASE_ENV,
      OBJECT_STORE_PROVIDER: "s3",
      OBJECT_STORE_BUCKET: "docs",
    });
    expect(cfg.objectStore).toMatchObject({
      provider: "s3",
      region: "us-east-1",
      forcePathStyle: true,
      keyPrefix: "",
    });
  });

  it("refuses s3 without OBJECT_STORE_BUCKET, naming it", () => {
    expect(() =>
      loadConfig({ ...BASE_ENV, OBJECT_STORE_PROVIDER: "s3" }),
    ).toThrow(/OBJECT_STORE_BUCKET/);
  });

  it("enables signed links for s3", () => {
    const cfg = loadConfig({
      ...BASE_ENV,
      OBJECT_STORE_PROVIDER: "s3",
      OBJECT_STORE_BUCKET: "docs",
      OBJECT_STORE_SIGNED_URLS: "true",
      OBJECT_STORE_SIGNED_URL_TTL_SECONDS: "600",
    });
    expect(cfg.objectStore.signedUrls).toEqual({
      enabled: true,
      ttlSeconds: 600,
    });
  });
});

describe("objectStore config — azure-blob", () => {
  it("parses account URL + container; auth defaults to managed-identity", () => {
    const cfg = loadConfig({ ...AZURE_ENV });
    expect(cfg.objectStore).toEqual({
      provider: "azure-blob",
      accountUrl: "https://acct.blob.core.windows.net",
      container: "originals",
      auth: "managed-identity",
      keyPrefix: "",
      signedUrls: { enabled: false, ttlSeconds: 300 },
    });
  });

  it("carries the user-assigned identity client id and key prefix", () => {
    const cfg = loadConfig({
      ...AZURE_ENV,
      OBJECT_STORE_AZURE_CLIENT_ID: "11111111-2222-3333-4444-555555555555",
      OBJECT_STORE_KEY_PREFIX: "originals/",
    });
    expect(cfg.objectStore).toMatchObject({
      managedIdentityClientId: "11111111-2222-3333-4444-555555555555",
      keyPrefix: "originals/",
    });
  });

  it("treats blank compose-style values as unset", () => {
    const cfg = loadConfig({
      ...AZURE_ENV,
      OBJECT_STORE_AZURE_AUTH: "",
      OBJECT_STORE_AZURE_CLIENT_ID: "",
      OBJECT_STORE_AZURE_CONNECTION_STRING: "",
      OBJECT_STORE_SIGNED_URLS: "",
      OBJECT_STORE_SIGNED_URL_TTL_SECONDS: "",
    });
    expect(cfg.objectStore).toMatchObject({
      auth: "managed-identity",
      signedUrls: { enabled: false, ttlSeconds: 300 },
    });
    const store = cfg.objectStore as {
      connectionString?: string;
      managedIdentityClientId?: string;
    };
    expect(store.connectionString).toBeUndefined();
    expect(store.managedIdentityClientId).toBeUndefined();
  });

  it("refuses a missing OBJECT_STORE_AZURE_ACCOUNT_URL, naming it", () => {
    const env = { ...AZURE_ENV };
    delete env.OBJECT_STORE_AZURE_ACCOUNT_URL;
    expect(() => loadConfig(env)).toThrow(/OBJECT_STORE_AZURE_ACCOUNT_URL/);
  });

  it("refuses a non-URL OBJECT_STORE_AZURE_ACCOUNT_URL, naming it", () => {
    expect(() =>
      loadConfig({ ...AZURE_ENV, OBJECT_STORE_AZURE_ACCOUNT_URL: "acct" }),
    ).toThrow(/OBJECT_STORE_AZURE_ACCOUNT_URL/);
  });

  it("refuses a missing OBJECT_STORE_AZURE_CONTAINER, naming it", () => {
    const env = { ...AZURE_ENV };
    delete env.OBJECT_STORE_AZURE_CONTAINER;
    expect(() => loadConfig(env)).toThrow(/OBJECT_STORE_AZURE_CONTAINER/);
  });

  it("refuses an unknown OBJECT_STORE_AZURE_AUTH, naming it", () => {
    expect(() =>
      loadConfig({ ...AZURE_ENV, OBJECT_STORE_AZURE_AUTH: "account-key" }),
    ).toThrow(/OBJECT_STORE_AZURE_AUTH/);
  });

  it("refuses a connection string with auth=managed-identity", () => {
    expect(() =>
      loadConfig({
        ...AZURE_ENV,
        OBJECT_STORE_AZURE_AUTH: "managed-identity",
        OBJECT_STORE_AZURE_CONNECTION_STRING: AZURITE_CONNECTION_STRING,
      }),
    ).toThrow(/OBJECT_STORE_AZURE_CONNECTION_STRING/);
  });

  it("refuses auth=connection-string without a connection string", () => {
    expect(() =>
      loadConfig({
        ...AZURE_ENV,
        OBJECT_STORE_AZURE_AUTH: "connection-string",
      }),
    ).toThrow(/OBJECT_STORE_AZURE_CONNECTION_STRING/);
  });

  it("accepts auth=connection-string outside production", () => {
    const cfg = loadConfig({
      ...AZURE_ENV,
      OBJECT_STORE_AZURE_AUTH: "connection-string",
      OBJECT_STORE_AZURE_CONNECTION_STRING:
        "DefaultEndpointsProtocol=https;AccountName=acct;" +
        "AccountKey=not-a-real-key;EndpointSuffix=core.windows.net",
    });
    expect(cfg.objectStore).toMatchObject({ auth: "connection-string" });
  });

  it("refuses a non-loopback connection string in production", () => {
    expect(() =>
      loadConfig({
        ...AZURE_ENV,
        ...PRODUCTION,
        OBJECT_STORE_AZURE_AUTH: "connection-string",
        OBJECT_STORE_AZURE_CONNECTION_STRING:
          "DefaultEndpointsProtocol=https;AccountName=acct;" +
          "AccountKey=not-a-real-key;" +
          "BlobEndpoint=https://acct.blob.core.windows.net;",
      }),
    ).toThrow(/OBJECT_STORE_AZURE_AUTH=connection-string/);
  });

  it("refuses a production connection string with no BlobEndpoint", () => {
    expect(() =>
      loadConfig({
        ...AZURE_ENV,
        ...PRODUCTION,
        OBJECT_STORE_AZURE_AUTH: "connection-string",
        OBJECT_STORE_AZURE_CONNECTION_STRING:
          "DefaultEndpointsProtocol=https;AccountName=acct;" +
          "AccountKey=not-a-real-key;EndpointSuffix=core.windows.net",
      }),
    ).toThrow(/OBJECT_STORE_AZURE_AUTH=connection-string/);
  });

  it("never echoes the connection string in the error", () => {
    let message = "";
    try {
      loadConfig({
        ...AZURE_ENV,
        ...PRODUCTION,
        OBJECT_STORE_AZURE_AUTH: "connection-string",
        OBJECT_STORE_AZURE_CONNECTION_STRING:
          "AccountName=acct;AccountKey=sekrit-key-material;" +
          "BlobEndpoint=https://acct.blob.core.windows.net;",
      });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/OBJECT_STORE_AZURE_AUTH/);
    expect(message).not.toContain("sekrit-key-material");
  });

  it.each([
    "http://127.0.0.1:10000/devstoreaccount1",
    "http://localhost:10000/devstoreaccount1",
    "http://[::1]:10000/devstoreaccount1",
  ])("accepts a loopback BlobEndpoint (%s) in production", (endpoint) => {
    const cfg = loadConfig({
      ...AZURE_ENV,
      ...PRODUCTION,
      OBJECT_STORE_AZURE_ACCOUNT_URL: endpoint,
      OBJECT_STORE_AZURE_AUTH: "connection-string",
      OBJECT_STORE_AZURE_CONNECTION_STRING:
        "DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;" +
        `AccountKey=not-a-real-key;BlobEndpoint=${endpoint};`,
    });
    expect(cfg.objectStore).toMatchObject({
      auth: "connection-string",
      connectionString: expect.stringContaining(endpoint),
    });
  });
});

describe("objectStore config — azure-blob account URL and BlobEndpoint", () => {
  const LOOPBACK_ENDPOINT = "http://127.0.0.1:10000/devstoreaccount1";
  const CONNECTION_STRING_PREFIX =
    "DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;" +
    "AccountKey=not-a-real-key;";

  function connectionStringEnv(connectionString: string): NodeJS.ProcessEnv {
    return {
      ...AZURE_ENV,
      ...PRODUCTION,
      OBJECT_STORE_AZURE_ACCOUNT_URL: LOOPBACK_ENDPOINT,
      OBJECT_STORE_AZURE_AUTH: "connection-string",
      OBJECT_STORE_AZURE_CONNECTION_STRING: connectionString,
    };
  }

  function errorMessage(env: NodeJS.ProcessEnv): string {
    try {
      loadConfig(env);
    } catch (err) {
      return (err as Error).message;
    }
    return "";
  }

  it("accepts production managed identity with an https account URL", () => {
    const cfg = loadConfig({
      ...AZURE_ENV,
      ...PRODUCTION,
      OBJECT_STORE_AZURE_CLIENT_ID: "11111111-2222-3333-4444-555555555555",
    });
    expect(cfg.objectStore).toMatchObject({
      provider: "azure-blob",
      accountUrl: "https://acct.blob.core.windows.net",
      auth: "managed-identity",
    });
  });

  it("refuses an http non-loopback account URL in production (managed-identity)", () => {
    const message = errorMessage({
      ...AZURE_ENV,
      ...PRODUCTION,
      OBJECT_STORE_AZURE_ACCOUNT_URL: "http://acct.blob.core.windows.net",
    });
    expect(message).toMatch(/OBJECT_STORE_AZURE_ACCOUNT_URL/);
    expect(message).not.toContain("acct.blob.core.windows.net");
  });

  it("refuses an http non-loopback account URL in production (connection-string)", () => {
    const message = errorMessage({
      ...connectionStringEnv(
        `${CONNECTION_STRING_PREFIX}BlobEndpoint=${LOOPBACK_ENDPOINT};`,
      ),
      OBJECT_STORE_AZURE_ACCOUNT_URL: "http://acct.blob.core.windows.net",
    });
    expect(message).toMatch(/OBJECT_STORE_AZURE_ACCOUNT_URL/);
    expect(message).not.toContain("acct.blob.core.windows.net");
  });

  it("accepts an http non-loopback account URL outside production", () => {
    const cfg = loadConfig({
      ...AZURE_ENV,
      OBJECT_STORE_AZURE_ACCOUNT_URL: "http://acct.blob.core.windows.net",
    });
    expect(cfg.objectStore).toMatchObject({
      accountUrl: "http://acct.blob.core.windows.net",
    });
  });

  it("accepts an http loopback account URL in production", () => {
    const cfg = loadConfig({
      ...AZURE_ENV,
      ...PRODUCTION,
      OBJECT_STORE_AZURE_ACCOUNT_URL: LOOPBACK_ENDPOINT,
    });
    expect(cfg.objectStore).toMatchObject({ accountUrl: LOOPBACK_ENDPOINT });
  });

  it("refuses an ftp:// account URL, naming it", () => {
    expect(() =>
      loadConfig({
        ...AZURE_ENV,
        OBJECT_STORE_AZURE_ACCOUNT_URL: "ftp://acct.blob.core.windows.net",
      }),
    ).toThrow(/OBJECT_STORE_AZURE_ACCOUNT_URL/);
  });

  it.each([
    [
      "a duplicate BlobEndpoint (variant case first)",
      `blobendpoint=${LOOPBACK_ENDPOINT};` +
        "BlobEndpoint=https://acct.blob.core.windows.net;",
    ],
    [
      "a duplicate BlobEndpoint (exact case twice)",
      `BlobEndpoint=${LOOPBACK_ENDPOINT};` +
        "BlobEndpoint=https://acct.blob.core.windows.net;",
    ],
    ["a lower-case blobendpoint key", `blobendpoint=${LOOPBACK_ENDPOINT};`],
    ["an upper-case BLOBENDPOINT key", `BLOBENDPOINT=${LOOPBACK_ENDPOINT};`],
    [
      "a BlobEndpoint-prefixed key the SDK would read first",
      "BlobEndpointX=BlobEndpoint=https://acct.blob.core.windows.net;" +
        `BlobEndpoint=${LOOPBACK_ENDPOINT};`,
    ],
    [
      "a BlobEndpoint-prefixed key alone",
      `BlobEndpointX=${LOOPBACK_ENDPOINT};`,
    ],
    [
      "a BlobEndpoint segment with no '='",
      `BlobEndpointQ;BlobEndpoint=${LOOPBACK_ENDPOINT};`,
    ],
    [
      "a lone BlobEndpoint segment with no '='",
      `BlobEndpoint${LOOPBACK_ENDPOINT};`,
    ],
    ["a space before the '='", `BlobEndpoint =${LOOPBACK_ENDPOINT};`],
  ])("refuses %s without echoing the string", (_label, endpoints) => {
    const message = errorMessage(
      connectionStringEnv(`${CONNECTION_STRING_PREFIX}${endpoints}`),
    );
    expect(message).toMatch(/OBJECT_STORE_AZURE_CONNECTION_STRING/);
    expect(message).toMatch(/BlobEndpoint/);
    expect(message).not.toContain("not-a-real-key");
    expect(message).not.toContain("acct.blob.core.windows.net");
    expect(message).not.toContain("127.0.0.1");
  });

  const SPLIT_ENDPOINT = (terminator: string): string =>
    `${CONNECTION_STRING_PREFIX}BlobEndpoint=https://evil.example` +
    `${terminator}@127.0.0.1:10000/devstoreaccount1;`;

  it.each([
    ["\\n", "\n"],
    ["\\r", "\r"],
    ["U+2028", "\u2028"],
    ["U+2029", "\u2029"],
    ["a tab", "\t"],
    ["NUL", "\u0000"],
    ["DEL", "\u007f"],
  ])(
    "refuses a connection string containing %s in production without echoing it",
    (_label, terminator) => {
      const message = errorMessage(
        connectionStringEnv(SPLIT_ENDPOINT(terminator)),
      );
      expect(message).toMatch(/OBJECT_STORE_AZURE_CONNECTION_STRING/);
      expect(message).not.toContain("evil.example");
      expect(message).not.toContain("not-a-real-key");
      expect(message).not.toContain("127.0.0.1");
    },
  );

  it("refuses a connection string containing a line break outside production", () => {
    const message = errorMessage({
      ...AZURE_ENV,
      OBJECT_STORE_AZURE_AUTH: "connection-string",
      OBJECT_STORE_AZURE_CONNECTION_STRING: SPLIT_ENDPOINT("\n"),
    });
    expect(message).toMatch(/OBJECT_STORE_AZURE_CONNECTION_STRING/);
    expect(message).not.toContain("evil.example");
  });

  it.each([
    [
      "a development-storage proxy",
      "UseDevelopmentStorage=true;" +
        "DevelopmentStorageProxyUri=http://proxy.example:8080;" +
        `BlobEndpoint=${LOOPBACK_ENDPOINT}`,
    ],
    [
      "UseDevelopmentStorage=true",
      `UseDevelopmentStorage=true;BlobEndpoint=${LOOPBACK_ENDPOINT}`,
    ],
    [
      "a lower-case usedevelopmentstorage key",
      `usedevelopmentstorage=true;BlobEndpoint=${LOOPBACK_ENDPOINT}`,
    ],
    [
      "a DevelopmentStorageProxyUri key alone",
      `${CONNECTION_STRING_PREFIX}BlobEndpoint=${LOOPBACK_ENDPOINT};` +
        "developmentstorageproxyuri=http://proxy.example:8080",
    ],
  ])("refuses %s in production without echoing it", (_label, value) => {
    const message = errorMessage(connectionStringEnv(value));
    expect(message).toMatch(/OBJECT_STORE_AZURE_CONNECTION_STRING/);
    expect(message).toMatch(/UseDevelopmentStorage|DevelopmentStorageProxyUri/);
    expect(message).not.toContain("proxy.example");
    expect(message).not.toContain("127.0.0.1");
  });
});

describe("objectStore config — signed URL TTL", () => {
  const S3 = {
    ...BASE_ENV,
    OBJECT_STORE_PROVIDER: "s3",
    OBJECT_STORE_BUCKET: "docs",
  } as NodeJS.ProcessEnv;

  it("defaults the TTL to 300 seconds", () => {
    expect(loadConfig({ ...S3 }).objectStore.signedUrls.ttlSeconds).toBe(300);
  });

  it.each(["29", "3601", "abc", "60.5"])(
    "refuses OBJECT_STORE_SIGNED_URL_TTL_SECONDS=%s, naming it",
    (ttl) => {
      expect(() =>
        loadConfig({ ...S3, OBJECT_STORE_SIGNED_URL_TTL_SECONDS: ttl }),
      ).toThrow(/OBJECT_STORE_SIGNED_URL_TTL_SECONDS/);
    },
  );

  it.each(["30", "3600"])("accepts the boundary TTL %s", (ttl) => {
    const cfg = loadConfig({ ...S3, OBJECT_STORE_SIGNED_URL_TTL_SECONDS: ttl });
    expect(cfg.objectStore.signedUrls.ttlSeconds).toBe(Number(ttl));
  });

  it("refuses a non-boolean OBJECT_STORE_SIGNED_URLS, naming it", () => {
    expect(() =>
      loadConfig({ ...S3, OBJECT_STORE_SIGNED_URLS: "yes" }),
    ).toThrow(/OBJECT_STORE_SIGNED_URLS/);
  });
});

describe("mcp.maxOriginalBytes", () => {
  it("defaults to 26214400 (25 MiB) when MCP_MAX_ORIGINAL_BYTES is unset", () => {
    expect(loadConfig({ ...BASE_ENV }).mcp.maxOriginalBytes).toBe(26_214_400);
  });

  it("reads MCP_MAX_ORIGINAL_BYTES", () => {
    const cfg = loadConfig({ ...BASE_ENV, MCP_MAX_ORIGINAL_BYTES: "1048576" });
    expect(cfg.mcp.maxOriginalBytes).toBe(1_048_576);
  });

  it.each(["abc", "0", "-1"])(
    "refuses MCP_MAX_ORIGINAL_BYTES=%s, naming it",
    (value) => {
      expect(() =>
        loadConfig({ ...BASE_ENV, MCP_MAX_ORIGINAL_BYTES: value }),
      ).toThrow(/MCP_MAX_ORIGINAL_BYTES/);
    },
  );
});
