import { AgentApplication } from "@microsoft/agents-hosting";
import type {
  Authorization,
  AuthorizationOptions,
  TurnContext,
} from "@microsoft/agents-hosting";
import { decodeJwt } from "jose";

/**
 * Thrown whenever the bot cannot obtain a verified Entra `oid` for the
 * current Teams user via SSO. This is the fail-closed signal: callers must
 * treat it as "no identity available" and stop, never fall back to a
 * different identifier (email/UPN) or proceed unauthenticated.
 */
export class SsoRequiredError extends Error {
  constructor(message = "Teams SSO sign-in is required to continue.") {
    super(message);
    this.name = "SsoRequiredError";
  }
}

/**
 * SDK-agnostic dependencies for `resolveUserOid`. Both are injectable so the
 * resolution logic can be tested without the Agents SDK or a real JWT.
 */
export interface AuthDeps {
  /** The user's SSO token for the current turn, or `null` if the user has no
   * token yet (sign-in not completed / consent not granted). */
  getUserToken(context: TurnContext): Promise<string | null>;
  /** Extracts the `oid` claim from a JWT, or `null` if absent/unparseable. */
  decodeOid(jwt: string): string | null;
}

/**
 * Resolves the verified Entra `oid` for the Teams user driving the current
 * turn. Fails closed: any missing token or missing `oid` claim throws
 * `SsoRequiredError` rather than returning a fallback identifier (email/UPN
 * are never acceptable substitutes — see spec §2).
 */
export async function resolveUserOid(
  context: TurnContext,
  deps: AuthDeps,
): Promise<string> {
  const token = await deps.getUserToken(context);
  if (!token) {
    throw new SsoRequiredError();
  }

  const oid = deps.decodeOid(token);
  if (!oid) {
    throw new SsoRequiredError();
  }

  return oid;
}

// ---------------------------------------------------------------------------
// Production wiring — the Agents SDK's Azure Bot user authorization (D-42)
// ---------------------------------------------------------------------------

/** The id of the bot's one user authorization handler. */
export const SSO_HANDLER_ID = "sso";

const SIGN_IN_CARD_TITLE = "Sign in";
const SIGN_IN_CARD_TEXT =
  "Please sign in so the knowledge base bot can verify your access.";

/**
 * The bot's user authorization: one Azure Bot handler (the SDK's
 * `AzureBotAuthorization`, 1.10.2 `app/auth/handlers/azureBotAuthorization.ts`)
 * on the Azure Bot resource's OAuth connection setting, with Teams SSO on.
 * The handler sends the OAuthCard, stores the activity that needed sign-in,
 * redeems the `signin/tokenExchange` invoke and then resumes the stored
 * activity — which replaces the pending-question stash botbuilder needed.
 *
 * `connectionName` is the OAuth *connection setting name*
 * (`BOT_OAUTH_CONNECTION_NAME`), not the SSO scope URI.
 */
export function botAuthorization(connectionName: string): AuthorizationOptions {
  return {
    [SSO_HANDLER_ID]: {
      azureBotOAuthConnectionName: connectionName,
      enableSso: true,
      title: SIGN_IN_CARD_TITLE,
      text: SIGN_IN_CARD_TEXT,
    },
  };
}

/**
 * Production `AuthDeps.getUserToken`: the user's token from the SDK's SSO
 * handler. `AgentApplication` puts its `Authorization` in turn state for every
 * routed turn; the handler answers from the token it redeemed this turn, else
 * from the Bot Framework token service. Returns `null` (never throws) when
 * there is no authorization, no token, or the token service fails, so
 * `resolveUserOid` fails closed.
 */
export function createSsoTokenGetter(
  handlerId: string = SSO_HANDLER_ID,
): (context: TurnContext) => Promise<string | null> {
  return async (context: TurnContext): Promise<string | null> => {
    const authorization = context.turnState.get<Authorization | undefined>(
      AgentApplication.UserAuthorizationKey,
    );
    if (!authorization) {
      return null;
    }
    try {
      const { token } = await authorization.getToken(context, handlerId);
      return typeof token === "string" && token.length > 0 ? token : null;
    } catch {
      // Token-service errors (including "no token for user") must land on
      // the sign-in path, never bubble into an answered turn.
      return null;
    }
  };
}

/**
 * Decodes (never verifies) the `oid` claim from a JWT. Signature
 * verification is intentionally skipped: this token came from the SDK's
 * token-service calls (`UserTokenClient`), authenticated with the bot's own
 * credential, not from an untrusted caller, so we only need to read a claim.
 */
export function decodeOidFromJwt(jwt: string): string | null {
  try {
    const claims = decodeJwt(jwt);
    const oid = claims.oid;
    return typeof oid === "string" && oid.length > 0 ? oid : null;
  } catch {
    return null;
  }
}

/** Builds the production `AuthDeps` wired to the SDK's SSO handler. */
export function createProductionAuthDeps(
  handlerId: string = SSO_HANDLER_ID,
): AuthDeps {
  return {
    getUserToken: createSsoTokenGetter(handlerId),
    decodeOid: decodeOidFromJwt,
  };
}
