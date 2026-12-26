import { spawnSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { azureEndpoints, graphEndpoints } from "@rag/core";

interface MsalConfig {
  auth: {
    clientId: string;
    authority: string;
    clientSecret?: string;
    clientAssertion?: (cfg: unknown) => Promise<string>;
    clientCertificate?: {
      thumbprintSha256: string;
      privateKey: string;
      x5c?: string;
    };
  };
}

const msal = vi.hoisted(() => ({
  configs: [] as MsalConfig[],
  requests: [] as string[][],
}));
vi.mock("@azure/msal-node", () => ({
  ConfidentialClientApplication: class {
    constructor(config: MsalConfig) {
      msal.configs.push(config);
    }
    async acquireTokenByClientCredential(req: { scopes: string[] }) {
      msal.requests.push(req.scopes);
      return {
        accessToken: `at-${msal.requests.length}`,
        expiresOn: new Date(Date.now() + 3_600_000),
      };
    }
  },
}));

const identity = vi.hoisted(() => ({
  clientIds: [] as unknown[],
  scopes: [] as string[],
}));
vi.mock("@azure/identity", () => ({
  ManagedIdentityCredential: class {
    constructor(opts: { clientId: string }) {
      identity.clientIds.push(opts.clientId);
    }
    async getToken(scope: string) {
      identity.scopes.push(scope);
      return { token: "mi-assertion", expiresOnTimestamp: Date.now() + 1e6 };
    }
  },
}));

const { createTokenProvider, resetTokenProviders } =
  await import("./token-provider.js");
const { GraphClient } = await import("../sharepoint/client.js");

afterEach(() => {
  msal.configs.length = 0;
  msal.requests.length = 0;
  identity.clientIds.length = 0;
  identity.scopes.length = 0;
  resetTokenProviders();
});

const commercial = {
  tenantId: "tenant",
  clientId: "graph-app",
  endpoints: graphEndpoints("commercial"),
  tokenExchangeAudience: azureEndpoints("public").tokenExchangeAudience,
};

describe("createTokenProvider — managed identity", () => {
  it("managed-identity: exchanges an MI token for audience api://AzureADTokenExchange/.default as the client assertion", async () => {
    const provider = createTokenProvider({
      ...commercial,
      auth: { kind: "managed-identity", managedIdentityClientId: "core-mi" },
    });
    await expect(
      provider("https://graph.microsoft.com/.default"),
    ).resolves.toBe("at-1");
    const assertion = msal.configs[0]?.auth.clientAssertion;
    expect(msal.configs[0]?.auth.clientSecret).toBeUndefined();
    expect(typeof assertion).toBe("function");
    await expect(assertion!({})).resolves.toBe("mi-assertion");
    expect(identity.clientIds).toEqual(["core-mi"]);
    expect(identity.scopes).toEqual(["api://AzureADTokenExchange/.default"]);
    expect(msal.requests).toEqual([["https://graph.microsoft.com/.default"]]);
  });

  it("managed-identity in usgovernment uses api://AzureADTokenExchangeUSGov", async () => {
    const provider = createTokenProvider({
      tenantId: "tenant",
      clientId: "graph-app",
      endpoints: graphEndpoints("gcchigh"),
      tokenExchangeAudience:
        azureEndpoints("usgovernment").tokenExchangeAudience,
      auth: { kind: "managed-identity", managedIdentityClientId: "core-mi" },
    });
    await provider("https://graph.microsoft.us/.default");
    await msal.configs[0]!.auth.clientAssertion!({});
    expect(identity.scopes).toEqual([
      "api://AzureADTokenExchangeUSGov/.default",
    ]);
    expect(msal.configs[0]?.auth.authority).toBe(
      "https://login.microsoftonline.us/tenant",
    );
  });
});

describe("createTokenProvider — certificate", () => {
  let pemPath: string;
  let certPem: string;

  beforeAll(() => {
    const dir = mkdtempSync(join(tmpdir(), "graph-cert-"));
    const key = join(dir, "key.pem");
    const cert = join(dir, "cert.pem");
    const r = spawnSync("openssl", [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      key,
      "-out",
      cert,
      "-days",
      "1",
      "-subj",
      "/CN=rag-test",
    ]);
    if (r.status !== 0) throw new Error(`openssl failed: ${r.stderr}`);
    certPem = readFileSync(cert, "utf8");
    pemPath = join(dir, "graph.pem");
    writeFileSync(pemPath, readFileSync(key, "utf8") + certPem);
  });

  it("certificate: a rotated file is picked up on the next token acquisition, no restart", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const provider = createTokenProvider({
        ...commercial,
        auth: { kind: "certificate", certificatePemPath: pemPath },
      });
      await provider("https://graph.microsoft.com/.default");
      expect(msal.configs).toHaveLength(1);

      // Cached token, file unchanged: nothing is rebuilt.
      await provider("https://graph.microsoft.com/.default");
      expect(msal.configs).toHaveLength(1);

      // The file rotates (new mtime) and the cached token expires.
      const later = new Date(Date.now() + 2 * 3_600_000);
      utimesSync(pemPath, later, later);
      vi.setSystemTime(later);
      await provider("https://graph.microsoft.com/.default");
      expect(msal.configs).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("certificate: a half-written rotated file keeps the old app, and the next miss retries", async () => {
    const dir = mkdtempSync(join(tmpdir(), "graph-cert-rotate-"));
    const path = join(dir, "graph.pem");
    const good = readFileSync(pemPath, "utf8");
    writeFileSync(path, good);
    vi.useFakeTimers({ toFake: ["Date"] });
    const log = { warn: vi.fn() };
    try {
      const provider = createTokenProvider(
        {
          ...commercial,
          auth: { kind: "certificate", certificatePemPath: path },
        },
        { log },
      );
      await provider("https://graph.microsoft.com/.default");
      expect(msal.configs).toHaveLength(1);

      // Mid-rotation: the file changed but holds no private key yet.
      writeFileSync(path, certPem);
      const later = new Date(Date.now() + 2 * 3_600_000);
      utimesSync(path, later, later);
      vi.setSystemTime(later);
      await expect(
        provider("https://graph.microsoft.com/.default"),
      ).resolves.toBeTypeOf("string");
      expect(msal.configs).toHaveLength(1);
      // A bad rotation is visible: a fixed code, never the path or the error text.
      expect(log.warn).toHaveBeenCalledTimes(1);
      const [fields] = log.warn.mock.calls[0] as [Record<string, unknown>];
      expect(fields).toEqual({
        marker: "graph.cert_rotation_failed",
        errorName: "ConnectorAuthError",
      });
      expect(JSON.stringify(log.warn.mock.calls)).not.toContain(path);

      // The rotation completes: the next miss rebuilds around the new file.
      writeFileSync(path, good);
      const evenLater = new Date(later.getTime() + 2 * 3_600_000);
      utimesSync(path, evenLater, evenLater);
      vi.setSystemTime(evenLater);
      await provider("https://graph.microsoft.com/.default");
      expect(msal.configs).toHaveLength(2);
    } finally {
      vi.useRealTimers();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("certificate: builds an MSAL clientCertificate with thumbprintSha256 from the PEM", async () => {
    const provider = createTokenProvider({
      ...commercial,
      auth: { kind: "certificate", certificatePemPath: pemPath },
    });
    await provider("https://graph.microsoft.com/.default");
    const c = msal.configs[0]?.auth.clientCertificate;
    const expected = new X509Certificate(certPem).fingerprint256
      .replaceAll(":", "")
      .toLowerCase();
    expect(c?.thumbprintSha256.toLowerCase()).toBe(expected);
    expect(c?.privateKey).toContain("PRIVATE KEY-----");
    expect(c?.privateKey).not.toContain("CERTIFICATE");
    expect(c?.x5c).toContain("BEGIN CERTIFICATE");
    expect(msal.configs[0]?.auth.clientSecret).toBeUndefined();
  });

  it("refuses a PEM without a private key, naming the variable not the path", () => {
    const dir = mkdtempSync(join(tmpdir(), "graph-cert-bad-"));
    const bad = join(dir, "only-cert.pem");
    writeFileSync(bad, certPem);
    expect(() =>
      createTokenProvider({
        ...commercial,
        auth: { kind: "certificate", certificatePemPath: bad },
      }),
    ).toThrow(/MS_CLIENT_CERT_PATH/);
  });
});

describe("createTokenProvider — secret and caching", () => {
  it("secret: passes the client secret", async () => {
    await createTokenProvider({
      ...commercial,
      auth: { kind: "secret", clientSecret: "s3cret" },
    })("https://graph.microsoft.com/.default");
    expect(msal.configs[0]?.auth.clientSecret).toBe("s3cret");
    expect(msal.configs[0]?.auth.authority).toBe(
      "https://login.microsoftonline.com/tenant",
    );
  });

  it("caches a token per scope until it nears expiry", async () => {
    const provider = createTokenProvider({
      ...commercial,
      auth: { kind: "secret", clientSecret: "s" },
    });
    await provider("scope-a");
    await provider("scope-a");
    await provider("scope-b");
    expect(msal.requests).toEqual([["scope-a"], ["scope-b"]]);
  });

  it("provider is shared across GraphClient instances so a sync job does not re-fetch an MI token", async () => {
    const creds = {
      ...commercial,
      auth: {
        kind: "managed-identity" as const,
        managedIdentityClientId: "core-mi",
      },
    };
    expect(createTokenProvider(creds)).toBe(createTokenProvider(creds));
    const fetchImpl = vi.fn(async () => Response.json({}));
    for (let i = 0; i < 2; i++) {
      await new GraphClient(creds, {
        fetch: fetchImpl as unknown as typeof fetch,
      }).getJson("/sites/root");
    }
    expect(msal.configs).toHaveLength(1);
    expect(msal.requests).toHaveLength(1);
  });
});

describe("createTokenProvider — cache key", () => {
  const secretCreds = (clientSecret: string) => ({
    ...commercial,
    auth: { kind: "secret" as const, clientSecret },
  });

  it("reuses the provider for the same secret", () => {
    expect(createTokenProvider(secretCreds("s1"))).toBe(
      createTokenProvider(secretCreds("s1")),
    );
  });

  it("a rotated client secret gets a new provider", async () => {
    const before = createTokenProvider(secretCreds("old-secret"));
    const after = createTokenProvider(secretCreds("new-secret"));
    expect(after).not.toBe(before);
    await after("https://graph.microsoft.com/.default");
    expect(msal.configs.at(-1)?.auth.clientSecret).toBe("new-secret");
  });
});
