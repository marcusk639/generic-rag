import {
  CloudAdapter,
  getAuthConfigWithDefaults,
} from "@microsoft/agents-hosting";
import type { Activity } from "@microsoft/agents-activity";
import type {
  AuthConfiguration,
  ConnectorClient,
  HeaderPropagationCollection,
  TurnContext,
  UserTokenClient,
} from "@microsoft/agents-hosting";
import { BOT_CONNECTION } from "./config.js";
import type { BotConfig } from "./config.js";

type Identity = TurnContext["identity"];

/**
 * The SDK `AuthConfiguration` for the bot's one connection, built from the
 * validated `BotConfig` (never re-read from env). Passed with an explicit
 * `connections` map so it replaces whatever the SDK would load from
 * `connections__*` variables, and run through the SDK's own defaults
 * (issuers, connection map) once, so the adapter and `authorizeJWT` verify
 * against the same settings. `validateIssuer` is on: inbound tokens must come
 * from the Bot Framework or the bot's tenant (the SDK default is off).
 */
export function botAuthConfig(config: BotConfig): AuthConfiguration {
  const settings: AuthConfiguration = {
    ...config.connection,
    connectionName: BOT_CONNECTION,
    validateIssuer: true,
  };
  const connectionsMap = [{ serviceUrl: "*", connection: BOT_CONNECTION }];
  const resolved = getAuthConfigWithDefaults({
    ...settings,
    connections: new Map([[BOT_CONNECTION, settings]]),
    connectionsMap,
  });
  // The SDK returns the defaulted settings at the top level but puts the
  // caller's raw map back in `connections` (1.10.2 getAuthConfigWithDefaults);
  // the per-connection entry is what authorizeJWT and the token providers
  // read, so it gets the defaulted copy.
  const { connections: _raw, connectionsMap: _map, ...defaulted } = resolved;
  return {
    ...defaulted,
    connections: new Map([[BOT_CONNECTION, defaulted]]),
    connectionsMap,
  };
}

/**
 * `CloudAdapter` whose Bot Framework endpoints come from the cloud profile
 * (`azureEndpoints(AZURE_CLOUD).botFramework`, C1) instead of the SDK's
 * commercial defaults. The public values equal the SDK's, so a commercial bot
 * behaves exactly as the stock adapter; in usgovernment (Task E3):
 *
 * - user tokens (sign-in, SSO exchange) go to the profile's token service
 *   with the Government scope (the SDK default is `TOKEN_SERVICE_ENDPOINT` /
 *   `https://api.botframework.com`);
 * - replies to the channel carry a token for `https://api.botframework.us`
 *   (1.10.2 hardcodes `https://api.botframework.com` for Bot Service tokens,
 *   cloudAdapter.js createConnectorClientWithIdentity).
 *
 * Agents SDK 1.10.2 has no channel-service setting: inbound Government tokens
 * are verified through the issuer (`api.botframework.us`, keys from
 * `login.botframework.azure.us`), which jwt-middleware.js derives from the
 * `login.microsoftonline.us` authority, so `botFramework.channelService` is
 * not passed anywhere.
 */
export class KbCloudAdapter extends CloudAdapter {
  constructor(
    authConfig: AuthConfiguration,
    private readonly botFramework: BotConfig["botFramework"],
  ) {
    super(authConfig);
  }

  /**
   * A Bot Service token carries no `azp`/`appid`, and the SDK then asks for a
   * token to the commercial Bot Framework scope. Give it the profile's scope
   * instead, on a copy (the SDK reads `azp` only to choose that scope; the
   * token provider is chosen by `aud`). A caller that names its app id
   * (agent to agent) and agentic requests keep the SDK's behaviour.
   */
  protected override createConnectorClientWithIdentity(
    identity: Identity,
    activity: Activity,
    headers?: HeaderPropagationCollection,
  ): Promise<ConnectorClient> {
    const bareBotService =
      identity?.aud &&
      !identity.azp &&
      !identity.appid &&
      !activity.isAgenticRequest();
    return super.createConnectorClientWithIdentity(
      bareBotService ? { ...identity, azp: this.botFramework.scope } : identity,
      activity,
      headers,
    );
  }

  protected override createUserTokenClient(
    identity: Identity,
    tokenServiceEndpoint: string = this.botFramework.tokenService,
    scope: string = this.botFramework.scope,
    audience?: string,
    headers?: HeaderPropagationCollection,
  ): Promise<UserTokenClient> {
    return super.createUserTokenClient(
      identity,
      tokenServiceEndpoint,
      scope,
      audience,
      headers,
    );
  }
}
