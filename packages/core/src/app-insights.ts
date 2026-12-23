/**
 * Application Insights connection-string helpers.
 */

/**
 * Return the `IngestionEndpoint` value of an Application Insights connection
 * string, exactly as given. Throws when the key is absent: the exporter would
 * otherwise fall back to a global ingestion host that the operator never
 * allow-listed.
 */
export function appInsightsIngestionEndpoint(connectionString: string): string {
  for (const part of connectionString.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim().toLowerCase() !== "ingestionendpoint") {
      continue;
    }
    const value = part.slice(eq + 1).trim();
    if (value) return value;
  }
  throw new Error(
    "APPLICATIONINSIGHTS_CONNECTION_STRING has no IngestionEndpoint; " +
      "the exporter would fall back to a global host that is not on the egress allow-list",
  );
}
