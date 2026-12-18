import { appInsightsIngestionEndpoint } from "@rag/core";
import type { InfraOutputs } from "./infra-outputs.js";
import type { DeploySettings } from "./settings.js";

/** The exporter polls this OneSettings host and has no off switch. */
const APP_INSIGHTS_SETTINGS_HOST = "settings.sdk.monitor.azure.com";

function hostOf(url: string): string {
  return new URL(url).hostname;
}

/** Hosts (no scheme) the apps may reach under `EGRESS_ALLOWED_HOSTS`. */
export function egressHosts(
  settings: DeploySettings,
  outputs: InfraOutputs,
): string[] {
  const hosts = [
    hostOf(outputs.openaiEndpoint),
    hostOf(outputs.blobAccountUrl),
  ];
  if (settings.features.appInsights) {
    hosts.push(
      hostOf(appInsightsIngestionEndpoint(outputs.appInsightsConnectionString)),
      APP_INSIGHTS_SETTINGS_HOST,
    );
  }
  hosts.push(...settings.extraEgressHosts);
  return [...new Set(hosts)];
}
