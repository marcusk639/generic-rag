import { appInsightsIngestionEndpoint } from "@rag/core";
import { SCANNER_APP } from "./app-specs/shared.js";
import type { InfraOutputs } from "./infra-outputs.js";
import type { DeploySettings } from "./settings.js";

/**
 * The exporter polls this OneSettings host and has no off switch. Its Azure
 * Government counterpart is UNVERIFIED, so it is left out there; an operator
 * who confirms it adds it through `extraEgressHosts`.
 */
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
    );
    if (settings.cloud.azure === "public") {
      hosts.push(APP_INSIGHTS_SETTINGS_HOST);
    }
  }
  if (settings.features.contentScanner) {
    // The worker's OllamaScanner asserts this host at boot.
    hosts.push(SCANNER_APP);
  }
  hosts.push(...settings.extraEgressHosts);
  return [...new Set(hosts)];
}
