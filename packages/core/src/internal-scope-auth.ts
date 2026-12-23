import { SignJWT, jwtVerify } from "jose";
import type { Principal } from "./access-control.js";
import type { AuthProvider } from "./auth.js";
import { normalizeConsumerId } from "./consumer-id.js";

/**
 * The scope-assertion token's payload shape. Signed by a trusted BFF (the web
 * app) after it resolves a user's access-group and direct grants via `resolveSourceIdsForUser`,
 * and verified here by Fastify — no DB round-trip on this side, since the BFF
 * already did the lookup.
 */
export interface InternalScopeTokenPayload {
  /** The signed-in user's stable identity key (e.g. an AAD object id). */
  sub: string;
  allowedSourceIds: string[];
  /**
   * The token stands for several people at once (a Teams channel or group
   * chat): `sub` is only the asker. The verifier marks the principal
   * `sharedScope`, so it never gets per-document ACL principals and sees only
   * `source`-mode documents (D-39). Absent for a one-person conversation.
   */
  shared?: true;
}

const ALG = "HS256";
const EXPIRY = "60s";
const CLOCK_TOLERANCE_SECONDS = 5;

/**
 * Sign a short-lived scope-assertion JWT. Called by a trusted BFF, never by
 * Fastify itself. `secret` must be at least 64 hex characters (256 bits of
 * entropy) for HS256 — enforced here since the BFF reads the secret directly
 * from process.env and never routes through config validation.
 */
export async function signInternalScopeToken(
  payload: InternalScopeTokenPayload,
  secret: string,
): Promise<string> {
  if (secret.length < 64) {
    throw new Error(
      "INTERNAL_SCOPE_JWT_SECRET must be at least 64 hex characters (256 bits of entropy for HS256) — " +
        "generate with: openssl rand -hex 32",
    );
  }
  const key = new TextEncoder().encode(secret);
  return new SignJWT({
    allowedSourceIds: payload.allowedSourceIds,
    ...(payload.shared === true ? { shared: true } : {}),
  })
    .setProtectedHeader({ alg: ALG })
    .setSubject(payload.sub)
    .setIssuedAt()
    .setExpirationTime(EXPIRY)
    .sign(key);
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === "string")
  );
}

/**
 * Verifies scope-assertion JWTs minted by a trusted BFF (see
 * `signInternalScopeToken`) and maps them directly to a `Principal` — no DB
 * lookup here, since the signer already resolved the scope.
 *
 * SECURITY: `algorithms: ["HS256"]` is passed explicitly to `jwtVerify` to
 * reject `alg: none` and algorithm-swap attacks. This is non-negotiable —
 * the token's claims directly control corpus-wide confidentiality scope.
 *
 * Supports multiple secrets (tried in order) so a secret can be rotated
 * without downtime: add the new secret, deploy, wait out the old tokens'
 * ~60s lifetime, then drop the old secret and redeploy — mirrors the
 * existing multi-token `API_TOKENS` rotation pattern.
 */
/**
 * One scope-token signer. `consumerId` names the application that holds this
 * secret (the web BFF, the Teams bot); every token THIS secret verifies acts
 * as that consumer. A bare string is the legacy form and binds no consumer.
 */
export interface InternalScopeSigner {
  secret: string;
  consumerId?: string;
}

export class InternalScopeAuthProvider implements AuthProvider {
  private readonly keys: { key: Uint8Array; consumerId?: string }[];

  constructor(signers: readonly (string | InternalScopeSigner)[]) {
    if (signers.length === 0) {
      throw new Error(
        "InternalScopeAuthProvider requires at least one secret; refusing to build a verifier that rejects every request",
      );
    }
    this.keys = signers.map((signer) => {
      const { secret, consumerId } =
        typeof signer === "string" ? { secret: signer } : signer;
      // Invalid → no consumer, never a throw: a bad id must not become an
      // authentication failure (config parsing already refused it loudly).
      const id = normalizeConsumerId(consumerId);
      return {
        key: new TextEncoder().encode(secret),
        ...(id !== undefined ? { consumerId: id } : {}),
      };
    });
  }

  async authenticate(credential: string): Promise<Principal | null> {
    for (const { key, consumerId } of this.keys) {
      try {
        const { payload } = await jwtVerify(credential, key, {
          algorithms: [ALG],
          clockTolerance: CLOCK_TOLERANCE_SECONDS,
        });
        const allowedSourceIds = payload["allowedSourceIds"];
        if (!isStringArray(allowedSourceIds)) return null;
        // `shared` is absent or exactly `true`. Any other value is a token no
        // signer of ours mints: refuse it rather than read it as personal.
        const shared = payload["shared"];
        if (shared !== undefined && shared !== true) return null;
        // The consumer is the one bound to the key that verified the token.
        // A `cid` claim is never read: every holder of a secret can write any
        // claim, so a claim cannot name a consumer — only the key can.
        return {
          kind: "scoped",
          allowedSourceIds,
          ...(typeof payload.sub === "string" ? { subject: payload.sub } : {}),
          ...(shared === true ? { sharedScope: true as const } : {}),
          ...(consumerId !== undefined ? { consumerId } : {}),
        };
      } catch {
        // This key didn't verify it — try the next one (rotation). Only
        // after every key has failed is the credential truly rejected.
      }
    }
    return null;
  }
}
