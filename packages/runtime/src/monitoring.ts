/**
 * Observability wrapper over @sentry/node or Azure Monitor (Application
 * Insights).
 *
 * Call `initMonitoring` once per process at startup with `config.monitoring`.
 * All exports are safe no-ops when neither backend is configured — call them
 * unconditionally without guards in the app code.
 */
import { appInsightsIngestionEndpoint, type Config } from "@rag/core";
import type { EgressPolicy } from "@rag/core";
import { useAzureMonitor } from "@azure/monitor-opentelemetry";
import { SpanStatusCode, trace } from "@opentelemetry/api";
import * as Sentry from "@sentry/node";

/**
 * Env var that turns off the Azure Monitor exporter's own usage telemetry
 * (statsbeat). Statsbeat posts to Microsoft-owned hosts that are not on the
 * egress allow-list. In @azure/monitor-opentelemetry-exporter 1.0.0-beta.47 this
 * legacy variable is the one that stops statsbeat entirely;
 * APPLICATIONINSIGHTS_STATSBEAT_DISABLED only drops the non-essential gauges.
 */
export const STATSBEAT_DISABLE_ENV = "APPLICATION_INSIGHTS_NO_STATSBEAT";

/** Set alongside STATSBEAT_DISABLE_ENV to also stop the SDK-stats exporter. */
const EXTRA_USAGE_TELEMETRY_OFF = [
  "APPLICATIONINSIGHTS_STATSBEAT_DISABLED",
  "APPLICATIONINSIGHTS_SDKSTATS_DISABLED",
] as const;

let azureMonitorOn = false;

export function initMonitoring(
  monitoring: Config["monitoring"],
  egress: Pick<EgressPolicy, "assertAllowed">,
): void {
  if (!monitoring) return;
  if (monitoring.sentryDsn) {
    Sentry.init({ dsn: monitoring.sentryDsn });
    return;
  }
  const connectionString = monitoring.appInsightsConnectionString;
  if (!connectionString) return;
  // Boot-time configuration check on the ingestion host only: the exporter's
  // own HTTP calls do not pass through EgressPolicy. The exporter also polls
  // settings.sdk.monitor.azure.com for SDK configuration (no off switch in
  // exporter 1.0.0-beta.47); this check does not cover that host.
  egress.assertAllowed(appInsightsIngestionEndpoint(connectionString));
  process.env[STATSBEAT_DISABLE_ENV] = "true";
  for (const name of EXTRA_USAGE_TELEMETRY_OFF) process.env[name] = "true";
  useAzureMonitor({
    azureMonitorExporterOptions: { connectionString },
    enableLiveMetrics: false,
    instrumentationOptions: {
      http: { enabled: true },
      postgreSql: { enabled: true },
      azureSdk: { enabled: true },
      mongoDb: { enabled: false },
      mySql: { enabled: false },
      redis: { enabled: false },
      redis4: { enabled: false },
      bunyan: { enabled: false },
      winston: { enabled: false },
    },
  });
  azureMonitorOn = true;
}

/**
 * Report an error with optional structured context. Goes to Sentry, or onto
 * an OpenTelemetry span when Azure Monitor is on. No-op when neither is
 * initialised.
 */
export function captureException(
  err: unknown,
  context?: Record<string, unknown>,
): void {
  if (azureMonitorOn) {
    const span = trace.getTracer("rag-runtime").startSpan("exception");
    if (context) {
      for (const [key, value] of Object.entries(context)) {
        span.setAttribute(key, safeAttribute(value));
      }
    }
    span.recordException(err instanceof Error ? err : String(err));
    span.setStatus({
      code: SpanStatusCode.ERROR,
      message: err instanceof Error ? err.message : String(err),
    });
    span.end();
    return;
  }
  Sentry.withScope((scope: Sentry.Scope) => {
    if (context) scope.setExtras(context);
    Sentry.captureException(err);
  });
}

function safeAttribute(value: unknown): string | number | boolean {
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}
