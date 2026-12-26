import { X509Certificate, createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import {
  ConfidentialClientApplication,
  type AuthenticationResult,
  type Configuration,
} from "@azure/msal-node";
import { ManagedIdentityCredential } from "@azure/identity";
import { ConnectorAuthError, type GraphEndpoints } from "@rag/core";

/**
 * How the Graph app registration proves itself (MS_AUTH):
 *   - `secret`: a client secret (today's default).
 *   - `certificate`: a PEM file holding the private key and the certificate.
 *   - `managed-identity`: no secret at all. The workload's user-assigned
 *     identity gets a token for the federation audience, and MSAL sends it
 *     as the app's client assertion (a federated identity credential on the
 *     app registration trusts that identity).
 */
export type GraphAuth =
  | { kind: "secret"; clientSecret: string }
  | { kind: "certificate"; certificatePemPath: string }
  | { kind: "managed-identity"; managedIdentityClientId: string };

export interface GraphCredentials {
  tenantId: string;
  clientId: string;
  auth: GraphAuth;
  /** `graphEndpoints(M365_CLOUD)`: authority, Graph host and scope. */
  endpoints: GraphEndpoints;
  /** `azureEndpoints(AZURE_CLOUD).tokenExchangeAudience`, for managed identity. */
  tokenExchangeAudience: string;
}

/** Returns a bearer token for `scope`, cached until it nears expiry. */
export type TokenProvider = (scope: string) => Promise<string>;

const REFRESH_MARGIN_MS = 60_000;

/**
 * One provider per (tenant, app, credential, authority): every GraphClient a
 * worker builds per sync job shares it, so a job does not re-run the
 * managed-identity exchange or re-read the certificate. The credential is part
 * of the key as a one-way fingerprint (never the raw secret), so a rotated
 * client secret gets a fresh provider without a restart.
 */
const providers = new Map<string, TokenProvider>();

/** The slice of a pino logger the provider uses. */
export interface TokenProviderLog {
  warn(fields: Record<string, unknown>, message: string): void;
}

/** Per shared provider: the latest logger a caller passed (they outlive callers). */
const logs = new Map<string, { log?: TokenProviderLog }>();

export function createTokenProvider(
  creds: GraphCredentials,
  opts: { log?: TokenProviderLog } = {},
): TokenProvider {
  const key = [
    creds.tenantId,
    creds.clientId,
    creds.auth.kind,
    credentialFingerprint(creds.auth),
    creds.endpoints.authorityHost,
  ].join("|");
  let state = logs.get(key);
  if (!state) {
    state = {};
    logs.set(key, state);
  }
  if (opts.log) state.log = opts.log;
  const existing = providers.get(key);
  if (existing) return existing;
  const provider = buildProvider(creds, state);
  providers.set(key, provider);
  return provider;
}

function credentialFingerprint(auth: GraphAuth): string {
  switch (auth.kind) {
    case "secret":
      return createHash("sha256").update(auth.clientSecret).digest("hex");
    case "certificate":
      // The file's content is re-read on rotation by the provider itself.
      return createHash("sha256").update(auth.certificatePemPath).digest("hex");
    case "managed-identity":
      return auth.managedIdentityClientId;
  }
}

/** Cheap change detector for a mounted certificate file (Key Vault rotation). */
function fileSignature(path: string): string {
  try {
    const st = statSync(path);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return "unreadable";
  }
}

/** Test seam: forget every cached provider. */
export function resetTokenProviders(): void {
  providers.clear();
  logs.clear();
}

function buildProvider(
  creds: GraphCredentials,
  state: { log?: TokenProviderLog },
): TokenProvider {
  const newApp = () =>
    new ConfidentialClientApplication({
      auth: {
        clientId: creds.clientId,
        authority: `${creds.endpoints.authorityHost}/${creds.tenantId}`,
        ...clientCredential(creds),
      },
    });
  const certPath =
    creds.auth.kind === "certificate" ? creds.auth.certificatePemPath : null;
  let signature = certPath ? fileSignature(certPath) : "";
  let msal = newApp();
  const cache = new Map<string, { value: string; expiresOnMs: number }>();
  return async (scope) => {
    const cached = cache.get(scope);
    if (cached && cached.expiresOnMs - Date.now() > REFRESH_MARGIN_MS) {
      return cached.value;
    }
    // Only on a cache miss (about hourly): a rotated certificate file is
    // picked up by rebuilding the MSAL app around the new key.
    if (certPath) {
      const current = fileSignature(certPath);
      if (current !== signature) {
        // A file caught mid-rotation fails to parse: keep the old app (its
        // certificate is still valid) and the old signature, so the next
        // miss tries the new file again.
        try {
          msal = newApp();
          signature = current;
        } catch (err) {
          // Keep serving on the previous app, but say so: a rotation that
          // never parses would otherwise stay invisible until the old
          // certificate expires. Fixed code and error class only, never the
          // path or the message.
          state.log?.warn(
            {
              marker: "graph.cert_rotation_failed",
              errorName: err instanceof Error ? err.name : "unknown",
            },
            "graph certificate changed but could not be loaded; keeping the previous one",
          );
        }
      }
    }
    let result: AuthenticationResult | null;
    try {
      result = await msal.acquireTokenByClientCredential({ scopes: [scope] });
    } catch (err) {
      throw new ConnectorAuthError(
        "microsoft graph: failed to acquire token",
        err,
      );
    }
    if (!result?.accessToken) {
      throw new ConnectorAuthError(
        "microsoft graph: token response had no access_token",
      );
    }
    cache.set(scope, {
      value: result.accessToken,
      expiresOnMs: result.expiresOn?.getTime() ?? Date.now() + 5 * 60_000,
    });
    return result.accessToken;
  };
}

function clientCredential(
  creds: GraphCredentials,
): Pick<
  Configuration["auth"],
  "clientSecret" | "clientCertificate" | "clientAssertion"
> {
  const { auth } = creds;
  switch (auth.kind) {
    case "secret":
      return { clientSecret: auth.clientSecret };
    case "certificate":
      return { clientCertificate: readCertificate(auth.certificatePemPath) };
    case "managed-identity": {
      const identity = new ManagedIdentityCredential({
        clientId: auth.managedIdentityClientId,
      });
      const scope = `${creds.tokenExchangeAudience}/.default`;
      return {
        clientAssertion: async () => {
          const token = await identity.getToken(scope);
          if (!token?.token) {
            throw new ConnectorAuthError(
              "microsoft graph: the managed identity returned no federation token",
            );
          }
          return token.token;
        },
      };
    }
  }
}

const PRIVATE_KEY =
  /-----BEGIN (?:RSA |EC )?PRIVATE KEY-----[\s\S]+?-----END (?:RSA |EC )?PRIVATE KEY-----/;
const CERTIFICATE =
  /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/;

/**
 * Reads MS_CLIENT_CERT_PATH: the private key and the certificate in one PEM.
 * MSAL wants the key and the certificate's SHA-256 thumbprint (hex); `x5c`
 * lets Entra accept a rolled certificate by subject name and issuer. Errors
 * name the variable, never the path or the key.
 */
function readCertificate(path: string): {
  thumbprintSha256: string;
  privateKey: string;
  x5c: string;
} {
  let pem: string;
  try {
    pem = readFileSync(path, "utf8");
  } catch {
    throw new ConnectorAuthError("MS_CLIENT_CERT_PATH could not be read");
  }
  const privateKey = pem.match(PRIVATE_KEY)?.[0];
  const certificate = pem.match(CERTIFICATE)?.[0];
  if (!privateKey || !certificate) {
    throw new ConnectorAuthError(
      "MS_CLIENT_CERT_PATH must hold both the private key and the certificate (PEM)",
    );
  }
  let thumbprintSha256: string;
  try {
    thumbprintSha256 = new X509Certificate(certificate).fingerprint256
      .replaceAll(":", "")
      .toLowerCase();
  } catch {
    throw new ConnectorAuthError(
      "MS_CLIENT_CERT_PATH holds a certificate that could not be parsed",
    );
  }
  return { thumbprintSha256, privateKey, x5c: certificate };
}
