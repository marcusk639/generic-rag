import {
  CloudAdapter,
  getAuthConfigWithDefaults,
} from "@microsoft/agents-hosting";
import type {
  AuthConfiguration,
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
 * `CloudAdapter` whose Bot Framework token service and scope come from the
 * cloud profile (`azureEndpoints(AZURE_CLOUD).botFramework`, C1) instead of
 * the SDK's commercial defaults (`TOKEN_SERVICE_ENDPOINT` env /
 * `https://api.botframework.com`). The public values equal the SDK's; Task
 * E3 owns and verifies the Government ones.
 */
export class KbCloudAdapter extends CloudAdapter {
  constructor(
    authConfig: AuthConfiguration,
    private readonly botFramework: BotConfig["botFramework"],
  ) {
    super(authConfig);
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
