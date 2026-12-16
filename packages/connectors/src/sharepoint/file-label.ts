import type { FileLabelReading } from "@rag/core";
import type { Logger } from "pino";
import type { GraphReader } from "./client.js";

/**
 * Reading a file's Microsoft Purview sensitivity label through Microsoft
 * Graph v1.0 `POST /drives/{drive-id}/items/{item-id}/extractSensitivityLabels`
 * (no request body). Used only when the source's label_source is `file` or
 * `file-required`.
 *
 * Documented behaviour (learn.microsoft.com, "driveItem:
 * extractSensitivityLabels", v1.0):
 *  - 200 with an `extractSensitivityLabelsResult`: `{ "labels": [ {
 *    sensitivityLabelId, assignmentMethod, tenantId } ] }`; the reference
 *    example wraps it as `{ "value": { "labels": [...] } }`, so both are read.
 *    A file can carry SEVERAL labels, from other tenants too.
 *  - 423 Locked when the file is protected so that SharePoint cannot open it
 *    (`fileDoubleKeyEncrypted`, `fileDecryptionNotSupported`,
 *    `fileDecryptionDeferred`, `unknownFutureValue`).
 *  - Permissions: Files.Read.All (application, least privileged), or
 *    Sites.Read.All and above. Not on Graph's metered-API list (its sibling
 *    assignSensitivityLabel is).
 *  - Side effect: when SharePoint's stored label metadata is stale, the call
 *    extracts the label from the content and UPDATES the item's stored
 *    metadata, so a read-only sync can modify item metadata.
 *  - Supported for "supported file extensions" only; the failure for any
 *    other file, and the no-label response, are not documented.
 *
 * Fail-closed mapping, never a fallback: only a 200 whose `labels` is an
 * explicitly EMPTY array is `unlabelled`. Any error, timeout, non-200 status,
 * malformed body, label from another tenant, or a tenant this deployment
 * cannot identify is `unreadable`; 423 is `protected`. Both are refused by
 * the gate, and the file is never downloaded. The response does not say
 * whether a label applies encryption, so an ordinary 200 reports
 * `protection: "unknown"`: a protected file SharePoint CAN open is caught only
 * by leaving encrypting labels out of the policy's allow-list and by parse
 * failure quarantine.
 */
export const FILE_LABEL_TIMEOUT_MS = 30_000;

/** assignmentMethod values Graph documents; anything else is logged. */
const KNOWN_ASSIGNMENT_METHODS = new Set([
  "standard",
  "privileged",
  "auto",
  "unknownFutureValue",
]);

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * A short, fixed-alphabet token for an audit row: Graph error codes and JS
 * error names only, never a message (which could carry a URL or text).
 */
function token(value: unknown, fallback: string): string {
  return typeof value === "string" && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(value)
    ? value
    : fallback;
}

export interface ReadFileLabelOptions {
  /**
   * This deployment's Entra tenant id. A label from any other tenant refuses
   * the file; with no tenant id, every LABELLED file is refused.
   */
  tenantId: string | null;
  log?: Pick<Logger, "warn">;
}

export async function readFileLabel(
  graph: GraphReader,
  driveId: string,
  itemId: string,
  opts: ReadFileLabelOptions,
): Promise<FileLabelReading> {
  let res: { status: number; body: unknown };
  try {
    res = await graph.postAction(
      `/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(itemId)}/extractSensitivityLabels`,
      { timeoutMs: FILE_LABEL_TIMEOUT_MS },
    );
  } catch (err) {
    return {
      status: "unreadable",
      reason: token(err instanceof Error ? err.name : undefined, "error"),
    };
  }
  if (res.status === 423) {
    const code =
      isObject(res.body) && isObject(res.body.error)
        ? res.body.error.code
        : undefined;
    return { status: "protected", reason: token(code, "locked") };
  }
  if (res.status !== 200) {
    return { status: "unreadable", reason: `http${res.status}` };
  }
  return parseExtractedLabels(res.body, opts);
}

/** Parse a 200 body; anything but the documented shape is `unreadable`. */
export function parseExtractedLabels(
  body: unknown,
  opts: ReadFileLabelOptions,
): FileLabelReading {
  const result = isObject(body) && isObject(body.value) ? body.value : body;
  const labels = isObject(result) ? result.labels : undefined;
  if (!Array.isArray(labels)) {
    return { status: "unreadable", reason: "malformedResponse" };
  }
  if (labels.length === 0) return { status: "unlabelled" };
  const expectedTenant = opts.tenantId?.toLowerCase() ?? null;
  if (expectedTenant === null) {
    return { status: "unreadable", reason: "tenantNotConfigured" };
  }
  const ids: string[] = [];
  for (const label of labels) {
    if (!isObject(label)) {
      return { status: "unreadable", reason: "malformedLabel" };
    }
    const id = label.sensitivityLabelId;
    if (typeof id !== "string" || id.trim() === "") {
      return { status: "unreadable", reason: "malformedLabel" };
    }
    const tenant = label.tenantId;
    if (typeof tenant !== "string" || tenant.toLowerCase() !== expectedTenant) {
      return { status: "unreadable", reason: "foreignTenantLabel" };
    }
    const method = label.assignmentMethod;
    if (method !== undefined && !KNOWN_ASSIGNMENT_METHODS.has(String(method))) {
      // Metadata only: it does not change which label applies.
      opts.log?.warn(
        {
          assignmentMethod: token(method, "unrecognized"),
          marker: "sharepoint.unknown_label_assignment_method",
        },
        "file label has an assignment method Graph does not document",
      );
    }
    ids.push(id.trim());
  }
  return {
    status: "labelled",
    externalIds: [...new Set(ids)],
    protection: "unknown",
  };
}

/** A tenant id usable for label checks: only a GUID identifies a tenant. */
export function labelTenantIdFrom(
  explicit: string | undefined,
  credentialsTenant: string,
): string | null {
  const guid =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (explicit !== undefined) return guid.test(explicit) ? explicit : null;
  return guid.test(credentialsTenant) ? credentialsTenant : null;
}
