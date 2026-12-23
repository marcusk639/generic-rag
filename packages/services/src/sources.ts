import { randomUUID } from "node:crypto";
import {
  isSourceAllowed,
  NotFoundError,
  SourceCreationForbiddenError,
  StorageNotConfiguredError,
  ValidationError,
  type AuthorizationScope,
  type SourceKind,
} from "@rag/core";
import {
  createIngestionJob,
  createPendingUpload,
  createSource as insertSource,
  deleteIngestionJob,
  getSource as getSourceRow,
  listSources,
  purgeSource as purgeSourceQuery,
  setSourcePermissionEnforcement,
  toPublicSource,
  updateIngestionJob,
  type Source,
} from "@rag/db";
import { enqueueSync, SyncAlreadyRunningError } from "@rag/ingestion";
import type { ServiceDeps } from "./deps.js";
import {
  PermissionEnforcementForbiddenError,
  PermissionEnforcementUnavailableError,
} from "./errors.js";

export interface TriggerSyncInput {
  sourceId: string;
  mode: "full" | "incremental";
}

export interface TriggerSyncResult {
  jobId: string;
  ingestionId: string;
  mode: "full" | "incremental";
}

/**
 * Enqueue a background ingestion sync. Transport-agnostic core of
 * POST /sources/:id/sync and the `trigger_sync` MCP tool.
 *
 * C2a fix: this function is the *sole* writer of `ingestion_jobs` rows. It
 * creates exactly one row (status=pending) and threads its id into the queue
 * payload; the worker only transitions that row. Throws `NotFoundError` when
 * the source is unknown and `SyncAlreadyRunningError` (from `@rag/ingestion`,
 * via `enqueueSync`) when a sync is already pending/running. A source outside
 * `scope` throws the same `NotFoundError`, before any DB access.
 */
export async function triggerSync(
  deps: ServiceDeps,
  scope: AuthorizationScope,
  input: TriggerSyncInput,
): Promise<TriggerSyncResult> {
  await getSource(deps, scope, input.sourceId);

  // Record the run in our human-readable history table — the only place this
  // row is ever created.
  const ingestionRow = await createIngestionJob(deps.db, {
    sourceId: input.sourceId,
    mode: input.mode,
    status: "pending",
  });

  // Hand off to pg-boss for async execution, carrying the history row id so
  // the worker updates it rather than creating its own.
  let jobId: string;
  try {
    jobId = await enqueueSync(deps.queue, {
      sourceId: input.sourceId,
      mode: input.mode,
      ingestionId: ingestionRow.id,
    });
  } catch (err) {
    const isDuplicate = err instanceof SyncAlreadyRunningError;

    // A duplicate is expected and benign (the in-flight sync is doing the work),
    // so it stays out of the error log. A genuine enqueue failure must be
    // captured server-side here: a transport may reduce the thrown error to a
    // user-facing string (the `trigger_sync` MCP tool does), making this the
    // only guaranteed point of capture.
    if (!isDuplicate) {
      deps.logger.error(
        {
          err,
          sourceId: input.sourceId,
          ingestionId: ingestionRow.id,
          mode: input.mode,
        },
        "sync enqueue failed",
      );
    }

    // The row we just created is for a sync that will never run. A rejected
    // duplicate leaves no real attempt, so delete the row (the in-flight sync
    // owns its own). Any other enqueue failure is a genuine attempt that
    // failed — mark it `failed` so it stays auditable rather than stuck
    // `pending`. Cleanup must never mask the original error.
    try {
      if (isDuplicate) {
        await deleteIngestionJob(deps.db, ingestionRow.id);
      } else {
        await updateIngestionJob(deps.db, ingestionRow.id, {
          status: "failed",
        });
      }
    } catch {
      // Swallow cleanup failure; the original enqueue error is what matters.
    }
    throw err;
  }

  return { jobId, ingestionId: ingestionRow.id, mode: input.mode };
}

/**
 * List all registered sources with the `config` blob stripped.
 * Transport-agnostic core of GET /sources and the `list_sources` MCP tool.
 *
 * `scope` is the MANDATORY confidentiality boundary (P1 fix): a scoped
 * principal must only ever see the sources in its `allowedSourceIds` — never
 * the full corpus, regardless of transport. `enforcedSourceIds === null`
 * (admin) returns every row; an empty array (`DENY_ALL_SCOPE`) returns `[]`.
 */
export async function listPublicSources(
  deps: ServiceDeps,
  scope: AuthorizationScope,
): Promise<Omit<Source, "config">[]> {
  const rows = await listSources(deps.db);
  const publicRows = rows.map(toPublicSource);
  if (scope.enforcedSourceIds === null) return publicRows;
  const allowed = new Set(scope.enforcedSourceIds);
  return publicRows.filter((row) => allowed.has(row.id));
}

/**
 * Permanently delete a source and all associated data (documents, chunks,
 * ingestion jobs, pending uploads). Transport-agnostic core of
 * DELETE /sources/:id and the `purge_source` MCP tool.
 *
 * Throws `NotFoundError` when no source with that id exists, and the same
 * error, before touching the DB, when the source is outside `scope`.
 */
export async function purgeSource(
  deps: ServiceDeps,
  scope: AuthorizationScope,
  sourceId: string,
): Promise<void> {
  assertSourceInScope(scope, sourceId);
  const { deleted, storageKeys } = await purgeSourceQuery(deps.db, sourceId);
  if (!deleted) throw new NotFoundError(`Source ${sourceId} not found`);

  // The Postgres cascade is committed at this point. The originals live in the
  // object store and are NOT reached by it, so without this they outlive the
  // source that owned them — which is how a compliance purge left the corpus it was
  // performed over sitting in a third-party bucket.
  if (!deps.objectStore || storageKeys.length === 0) return;

  let failed = 0;
  for (const key of storageKeys) {
    try {
      await deps.objectStore.delete(key);
    } catch (err) {
      failed += 1;
      // Deliberately not rethrown. The rows are already gone, so failing here
      // would return an error for a purge that largely succeeded and invite a
      // retry against a source that no longer exists. The orphan is recorded
      // instead, with the key, so it can be swept up.
      deps.logger?.error(
        { err, sourceId, storageKey: key, marker: "purge.object_orphaned" },
        "source purged but its stored original could not be deleted; the " +
          "object is now orphaned in the bucket",
      );
    }
  }

  deps.logger?.info(
    {
      sourceId,
      objectsDeleted: storageKeys.length - failed,
      objectsOrphaned: failed,
    },
    "purged source originals from object storage",
  );
}

/**
 * The one source-level scope gate. A source outside `scope` throws exactly the
 * `NotFoundError` a missing id throws, so a scoped caller cannot tell the two
 * apart. Callers run it before any DB access.
 */
function assertSourceInScope(scope: AuthorizationScope, sourceId: string) {
  if (!isSourceAllowed(scope, sourceId)) throw sourceNotFound(sourceId);
}

function sourceNotFound(sourceId: string): NotFoundError {
  return new NotFoundError(`Source ${sourceId} not found`);
}

export interface CreateSourceInput {
  kind: SourceKind;
  name: string;
  config: Record<string, unknown>;
}

/**
 * Register a new source. Transport-agnostic core of POST /sources.
 *
 * Admin-only: a brand-new source has no id that a scoped allow-list could
 * contain, so only the unrestricted scope may create one. `config` is stripped
 * from the result because it may carry credential-like values.
 */
export async function createSource(
  deps: ServiceDeps,
  scope: AuthorizationScope,
  input: CreateSourceInput,
): Promise<Omit<Source, "config">> {
  if (scope.enforcedSourceIds !== null) {
    throw new SourceCreationForbiddenError();
  }
  // D-39: the key has one writer (setPermissionEnforcement), which also moves
  // the documents' ACL mode in the same transaction.
  if (Object.hasOwn(input.config, "enforcePermissions")) {
    throw new ValidationError(
      "enforcePermissions cannot be set in a source's config; use POST /sources/:id/permission-enforcement",
    );
  }
  const row = await insertSource(deps.db, {
    kind: input.kind,
    name: input.name,
    config: input.config,
  });
  return toPublicSource(row);
}

export interface SetPermissionEnforcementInput {
  sourceId: string;
  enabled: boolean;
  /** The acting admin's label, for the log line only. */
  actor: string;
}

export interface SetPermissionEnforcementResult {
  sourceId: string;
  enforcePermissions: boolean;
  /** The full resync enabling enqueued; `null` when disabling. */
  sync: TriggerSyncResult | null;
}

/**
 * Turn per-document permission enforcement (D-39) on or off for a source.
 * Transport-agnostic core of POST /sources/:id/permission-enforcement.
 *
 * Admin-only (refused before any DB read). Enabling is SharePoint-only: it
 * hides every existing document of the source (`setSourcePermissionEnforcement`)
 * and, only once that has committed, enqueues a FULL sync that writes each
 * document's ACL. Until that sync reaches a document it stays hidden from
 * every scoped caller (fail closed).
 *
 * A sync already in flight cannot cancel the resync: the sync queue is
 * `singleton` per source, so the full job queues behind it instead of being
 * dropped, and a `full` first job starts from a null cursor whatever cursor
 * the in-flight sync writes when it finishes. Enabling a source that already
 * enforces does not hide it again; it only enqueues the full resync again
 * (the recovery when an earlier enqueue failed). Disabling returns the
 * documents to `source` mode and enqueues nothing.
 */
export async function setPermissionEnforcement(
  deps: ServiceDeps,
  scope: AuthorizationScope,
  input: SetPermissionEnforcementInput,
): Promise<SetPermissionEnforcementResult> {
  if (scope.enforcedSourceIds !== null) {
    throw new PermissionEnforcementForbiddenError();
  }
  const { sourceId, enabled } = input;
  // Disabling needs no resolver; enabling without one would hide everything.
  if (enabled && !deps.groupResolver) {
    throw new PermissionEnforcementUnavailableError();
  }
  const row = await getSourceRow(deps.db, sourceId);
  if (!row) throw sourceNotFound(sourceId);
  if (enabled && row.kind !== "sharepoint") {
    throw new ValidationError(
      "permission enforcement is supported only for sharepoint sources",
    );
  }
  const alreadyEnforcing = row.config["enforcePermissions"] === true;
  if (!(enabled && alreadyEnforcing)) {
    await setSourcePermissionEnforcement(deps.db, sourceId, enabled);
  }
  const sync = enabled
    ? await triggerSync(deps, scope, { sourceId, mode: "full" })
    : null;
  deps.logger.info(
    {
      sourceId,
      enforcePermissions: enabled,
      actor: input.actor,
      ...(sync ? { ingestionId: sync.ingestionId } : {}),
      marker: "source.permission_enforcement_set",
    },
    "source permission enforcement set",
  );
  return { sourceId, enforcePermissions: enabled, sync };
}

/**
 * Fetch one source, `config` stripped. Transport-agnostic core of
 * GET /sources/:id; MCP tools use it to resolve a source's display name.
 */
export async function getSource(
  deps: ServiceDeps,
  scope: AuthorizationScope,
  sourceId: string,
): Promise<Omit<Source, "config">> {
  assertSourceInScope(scope, sourceId);
  const row = await getSourceRow(deps.db, sourceId);
  if (!row) throw sourceNotFound(sourceId);
  return toPublicSource(row);
}

/** A file the transport has received and validated, ready to stage. */
export interface StagedFile {
  filename: string;
  mimeType: string;
  content: Buffer;
}

export interface StageUploadResult extends TriggerSyncResult {
  documentId: string;
  filename: string;
}

/**
 * Stage one uploaded file into a `custom` source and enqueue the sync that
 * ingests it. Transport-agnostic core of POST /sources/:id/documents.
 *
 * `readFile` is invoked only after every target check passes (scope,
 * existence, kind, storage), so the transport never reads an upload body for
 * a denied or unusable target. The order after that is fixed: object, then
 * the `pending_uploads` row, then `triggerSync` — the worker's custom
 * connector finds the file through the row.
 */
export async function stageUpload(
  deps: ServiceDeps,
  scope: AuthorizationScope,
  sourceId: string,
  readFile: () => Promise<StagedFile>,
): Promise<StageUploadResult> {
  assertSourceInScope(scope, sourceId);
  const source = await getSourceRow(deps.db, sourceId);
  if (!source) throw sourceNotFound(sourceId);

  // Other kinds ingest from their external system via sync.
  if (source.kind !== "custom") {
    throw new ValidationError(
      "documents can only be uploaded to a 'custom' source",
    );
  }
  // Originals must be persisted so cited documents stay downloadable.
  const objectStore = deps.objectStore;
  if (!objectStore) throw new StorageNotConfiguredError();

  const file = await readFile();
  const externalId = randomUUID();
  const storageKey = `uploads/${sourceId}/${externalId}`;
  await objectStore.put(storageKey, file.content, file.mimeType);

  await createPendingUpload(deps.db, {
    sourceId,
    externalId,
    filename: file.filename,
    mimeType: file.mimeType,
    sizeBytes: file.content.byteLength,
    storageKey,
    storageBucket: objectStore.location,
  });

  const result = await triggerSync(deps, scope, {
    sourceId,
    mode: "incremental",
  });
  return { ...result, documentId: externalId, filename: file.filename };
}
