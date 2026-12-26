import type { Logger } from "pino";
import {
  type AclReading,
  type Connector,
  type ConnectorListOptions,
  type ConnectorListResult,
  DEFAULT_EXCLUDED_PATH_FRAGMENTS,
  isExcludedPath,
  type SourceDocument,
  ValidationError,
} from "@rag/core";
import { makeCursorCodec } from "../util/cursor.js";
import { paginate, type ConnectorPage } from "../util/paginate.js";
import {
  GraphClient,
  type GraphCredentials,
  type GraphReader,
} from "./client.js";
import { SharePointConfigSchema, type SharePointConfig } from "./config.js";
import { labelTenantIdFrom, readFileLabel } from "./file-label.js";
import { createTokenProvider } from "../microsoft/token-provider.js";
import { readItemAcl } from "./permissions.js";
import {
  createSiteGroupExpander,
  type SiteGroupExpander,
} from "./site-groups.js";

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Timeout for the one site lookup that site-group expansion needs. */
const SITE_LOOKUP_TIMEOUT_MS = 30_000;

/** Connector options the source row decides, not the connector config. */
export interface SharePointConnectorOptions {
  /**
   * Read each file's own sensitivity label (Graph extractSensitivityLabels).
   * Set when the source's label_source is `file` or `file-required`.
   */
  readFileLabels?: boolean;
  /**
   * Read each item's permissions into `SourceDocument.acl` (D-39). The
   * factory sets it from the source's `enforcePermissions`; when omitted the
   * connector config's `enforcePermissions` decides.
   */
  readPermissions?: boolean;
  /** Test seam; production expands through SharePoint REST. */
  siteGroups?: SiteGroupExpander;
}

interface DriveItem {
  id: string;
  name?: string;
  webUrl?: string;
  lastModifiedDateTime?: string;
  createdDateTime?: string;
  size?: number;
  file?: { mimeType?: string };
  folder?: { childCount?: number };
  deleted?: { state?: string };
  parentReference?: { driveId?: string; path?: string };
  createdBy?: { user?: { displayName?: string; email?: string } };
  lastModifiedBy?: { user?: { displayName?: string; email?: string } };
}

interface DeltaResponse {
  value: DriveItem[];
  "@odata.nextLink"?: string;
  "@odata.deltaLink"?: string;
}

interface DriveSummary {
  id: string;
  name?: string;
  webUrl?: string;
  driveType?: string;
}

interface DrivesResponse {
  value: DriveSummary[];
  "@odata.nextLink"?: string;
}

/**
 * The SharePoint cursor is a JSON envelope so we can both round-robin across
 * multiple document libraries on one site AND honor the per-drive deltaLink.
 *
 * Shape:
 *   {
 *     "drives":   ["driveId1", "driveId2"],   // queue of drives still to walk
 *     "current":  { "driveId": "...", "next": "https://..." | null,
 *                   "taken"?: ["itemId@version", ...] },   // mid-page resume (see below)
 *     "deltas":   { "driveId1": "deltaLink", ... }   // completed drives → resume token
 *   }
 *
 * On a delta sync we replay each drive's stored deltaLink.
 */
interface SharePointCursor {
  drives: string[];
  /**
   * The page in flight. `taken` (optional; absent on older cursors) lists the
   * items already handled from the page at `next` when the document budget
   * filled mid-page, as `takenKey`s: that same page is re-requested and those
   * items skipped. Graph delta links are opaque and page contents are not
   * order-stable, so resume is by item, never by position. Reset whenever the
   * cursor advances.
   */
  current: { driveId: string; next: string | null; taken?: string[] } | null;
  deltas: Record<string, string>;
}

/**
 * Resume-set key for an item: id plus version. A re-requested delta page
 * reports each item's current state, and the deltaLink saved once the page is
 * consumed already covers any edit made in between, so an item edited after it
 * was handled must NOT match (it is ingested again at its new version).
 */
function takenKey(item: { id: string; lastModifiedDateTime?: string }): string {
  return `${item.id}@${item.lastModifiedDateTime ?? ""}`;
}

function emptyCursor(): SharePointCursor {
  return { drives: [], current: null, deltas: {} };
}

const cursorCodec = makeCursorCodec<SharePointCursor>(
  "sharepoint",
  (parsed) => {
    const p = parsed as Partial<SharePointCursor>;
    return {
      drives: Array.isArray(p.drives) ? p.drives : [],
      current: p.current ?? null,
      deltas: p.deltas ?? {},
    };
  },
);

export class SharePointConnector implements Connector {
  readonly kind = "sharepoint";

  private readonly config: SharePointConfig;
  private readonly graph: GraphReader;
  private readonly logger: Logger;
  private readonly readFileLabels: boolean;
  private readonly labelTenantId: string | null;
  private readonly readPermissions: boolean;
  private readonly tenantId: string;
  private readonly credentials: GraphCredentials;
  private siteGroupsImpl: SiteGroupExpander | undefined;
  /** The site's webUrl, read once; a failed read is retried, never cached. */
  private siteWebUrlRead: Promise<string | null> | undefined;

  constructor(
    rawConfig: unknown,
    credentials: GraphCredentials,
    logger: Logger,
    // Optional injection point for tests; production wires a real GraphClient.
    graph?: GraphReader,
    options: SharePointConnectorOptions = {},
  ) {
    const parsed = SharePointConfigSchema.safeParse(rawConfig);
    if (!parsed.success) {
      throw new ValidationError(
        `invalid SharePoint config: ${parsed.error.message}`,
        parsed.error,
      );
    }
    this.config = parsed.data;
    this.logger = logger.child({ connector: "sharepoint" });
    this.graph = graph ?? new GraphClient(credentials, { log: this.logger });
    this.readFileLabels = options.readFileLabels === true;
    this.labelTenantId = labelTenantIdFrom(
      this.config.labelTenantId,
      credentials.tenantId,
    );
    this.credentials = credentials;
    this.tenantId = credentials.tenantId;
    this.siteGroupsImpl = options.siteGroups;
    this.readPermissions =
      options.readPermissions ?? this.config.enforcePermissions;
    // A tenant: principal and the everyone-except-external match need the
    // tenant's GUID; a half-configured enforcing source fails here, not as
    // a library of silently hidden documents.
    if (this.readPermissions && !GUID.test(this.tenantId)) {
      throw new ValidationError(
        "sharepoint enforcePermissions requires MS_TENANT_ID to be the tenant GUID",
      );
    }
  }

  /**
   * Read one item's access list (D-39) without downloading its content: the
   * scheduled ACL refresh calls this. Every failure is `unreadable`.
   */
  async readAcl(externalId: string): Promise<AclReading> {
    const sep = externalId.indexOf(":");
    if (sep <= 0 || sep === externalId.length - 1) {
      return { kind: "unreadable", reason: "invalidExternalId" };
    }
    return this.readItemAcl(
      externalId.slice(0, sep),
      externalId.slice(sep + 1),
    );
  }

  private readItemAcl(driveId: string, itemId: string): Promise<AclReading> {
    return readItemAcl(this.graph, this.siteGroups(), driveId, itemId, {
      tenantId: this.tenantId,
      siteWebUrl: () => this.siteWebUrl(),
      log: this.logger,
    });
  }

  /** Built on first use, so a source that never reads ACLs builds no MSAL app. */
  private siteGroups(): SiteGroupExpander {
    this.siteGroupsImpl ??= createSiteGroupExpander(
      createTokenProvider(this.credentials, { log: this.logger }),
      { tenantId: this.tenantId, log: this.logger },
    );
    return this.siteGroupsImpl;
  }

  private siteWebUrl(): Promise<string | null> {
    this.siteWebUrlRead ??= this.graph
      .getJson<{ webUrl?: unknown }>(
        `/sites/${encodeURIComponent(this.config.siteId)}?$select=webUrl`,
        { timeoutMs: SITE_LOOKUP_TIMEOUT_MS },
      )
      .then(
        (site) => (typeof site.webUrl === "string" ? site.webUrl : null),
        () => null,
      )
      .then((url) => {
        if (url === null) this.siteWebUrlRead = undefined;
        return url;
      });
    return this.siteWebUrlRead;
  }

  /** Cheap-ish auth probe: fetch the configured site. */
  async validate(): Promise<void> {
    await this.graph.getJson(
      `/sites/${encodeURIComponent(this.config.siteId)}`,
    );
  }

  async list(options: ConnectorListOptions = {}): Promise<ConnectorListResult> {
    return paginate<SharePointCursor>({
      maxItems: options.maxItems ?? 50,
      cursor: options.cursor
        ? cursorCodec.decode(options.cursor)
        : await this.bootstrapCursor(),
      encode: cursorCodec.encode,
      fetchPage: (cursor, remaining) => this.fetchPage(cursor, remaining),
    });
  }

  /**
   * Fetch one page from the in-flight drive (pulling the next drive off the
   * queue when none is active). The feed is exhausted only when no drive is in
   * flight AND the queue is empty.
   */
  private async fetchPage(
    cursor: SharePointCursor,
    remaining: number,
  ): Promise<ConnectorPage<SharePointCursor>> {
    // Pull the next drive off the queue when we don't have one in flight.
    if (!cursor.current) {
      const nextDriveId = cursor.drives.shift();
      if (!nextDriveId) {
        return { documents: [], cursor, done: true };
      }
      const resume = cursor.deltas[nextDriveId];
      cursor.current = { driveId: nextDriveId, next: resume ?? null };
    }

    const { driveId, next } = cursor.current;
    const url = next ?? this.initialDeltaUrl(driveId);
    const page = await this.graph.getJson<DeltaResponse>(url);

    const taken = new Set(
      Array.isArray(cursor.current.taken) ? cursor.current.taken : [],
    );
    // Ids handled on this call (downloaded, tombstoned, excluded or counted as
    // oversize), so a re-request of this page neither repeats nor recounts them.
    const handled: string[] = [];
    let truncated = false;

    const documents: SourceDocument[] = [];
    const deletions: string[] = [];
    let skippedOversize = 0;
    for (const item of page.value) {
      const key = takenKey(item);
      if (taken.has(key)) continue;
      // Tombstone: surface the deletion regardless of the document budget so a
      // page full of files can never hide a deletion behind the budget cutoff.
      if (item.deleted?.state) {
        deletions.push(`${driveId}:${item.id}`);
        handled.push(key);
        continue;
      }
      // Folders and non-file entries are structural, not documents.
      if (item.folder !== undefined || !item.file) continue;
      // Oversize files are skipped but COUNTED so the skip is observable
      // (surfaced in the ingestion run summary) rather than silent.
      if (
        typeof item.size === "number" &&
        item.size > this.config.maxFileBytes
      ) {
        skippedOversize++;
        this.logger.warn(
          {
            marker: "ingest.skip.oversize",
            id: item.id,
            size: item.size,
            max: this.config.maxFileBytes,
          },
          "sharepoint item exceeds maxFileBytes, skipping",
        );
        handled.push(key);
        continue;
      }
      // Excluded location: never download it. Reported as a deletion so a copy
      // indexed before the exclusion existed is removed.
      if (this.isExcluded(item)) {
        deletions.push(`${driveId}:${item.id}`);
        this.logger.debug(
          { marker: "ingest.skip.excluded_path", id: item.id },
          "sharepoint item is under an excluded path, skipping",
        );
        handled.push(key);
        continue;
      }
      // Document budget is full: keep scanning (to collect any later
      // tombstones) but stop downloading, and re-request this page next call.
      if (documents.length >= remaining) {
        truncated = true;
        continue;
      }
      const doc = await this.toSourceDocument(driveId, item);
      handled.push(key);
      if (doc) documents.push(doc);
    }

    if (truncated) {
      // Stay on this page (same `next`, so the same URL is re-requested) and
      // record what was handled. Neither the nextLink nor the deltaLink is
      // taken until the page is fully consumed — advancing here is what used
      // to drop the rest of the page. `handled` is non-empty (the budget only
      // fills after a download), so the encoded cursor always changes.
      cursor.current = {
        driveId,
        next,
        taken: [...taken, ...handled],
      };
    } else if (page["@odata.nextLink"]) {
      cursor.current = { driveId, next: page["@odata.nextLink"] };
    } else {
      if (page["@odata.deltaLink"]) {
        cursor.deltas[driveId] = page["@odata.deltaLink"];
      }
      cursor.current = null; // this drive is done for now
    }

    const done = cursor.current === null && cursor.drives.length === 0;
    return { documents, cursor, done, deletions, skippedOversize };
  }

  async fetch(externalId: string): Promise<SourceDocument> {
    // externalId encodes the drive + item: `${driveId}:${itemId}`.
    const sep = externalId.indexOf(":");
    if (sep < 0) {
      throw new ValidationError(
        `invalid sharepoint externalId (expected "<driveId>:<itemId>"): ${externalId}`,
      );
    }
    const driveId = externalId.slice(0, sep);
    const itemId = externalId.slice(sep + 1);

    const item = await this.graph.getJson<DriveItem>(
      `/drives/${driveId}/items/${itemId}`,
    );
    if (this.isExcluded(item)) {
      throw new ValidationError(
        `sharepoint item ${externalId} is under an excluded path`,
      );
    }
    const doc = await this.toSourceDocument(driveId, item, {
      forceFetch: true,
    });
    if (!doc) {
      throw new ValidationError(
        `sharepoint item ${externalId} is not a downloadable file`,
      );
    }
    return doc;
  }

  // --------------------------------------------------------------------------
  // Internals
  // --------------------------------------------------------------------------

  private isExcluded(item: DriveItem): boolean {
    return isExcludedPath(itemPath(item), [
      ...DEFAULT_EXCLUDED_PATH_FRAGMENTS,
      ...this.config.excludePaths,
    ]).excluded;
  }

  /**
   * Build the initial cursor. When `driveId` is configured we walk only that
   * drive. Otherwise we enumerate every document library on the site.
   */
  private async bootstrapCursor(): Promise<SharePointCursor> {
    const cursor = emptyCursor();
    if (this.config.driveId) {
      cursor.drives = [this.config.driveId];
      return cursor;
    }
    // Enumerate EVERY document library on the site. Graph paginates this
    // collection with `@odata.nextLink`; following it is required — a site
    // with more libraries than one Graph page would otherwise silently drop
    // every drive past the first page.
    const driveIds: string[] = [];
    let url: string | undefined = `/sites/${encodeURIComponent(
      this.config.siteId,
    )}/drives`;
    while (url) {
      const res: DrivesResponse = await this.graph.getJson<DrivesResponse>(url);
      for (const d of res.value) {
        if (d.driveType === undefined || d.driveType === "documentLibrary") {
          driveIds.push(d.id);
        }
      }
      url = res["@odata.nextLink"];
    }
    cursor.drives = driveIds;
    this.logger.debug(
      { siteId: this.config.siteId, drives: cursor.drives.length },
      "sharepoint bootstrapped cursor",
    );
    return cursor;
  }

  /** Construct the Graph delta URL for the configured scope on a drive. */
  private initialDeltaUrl(driveId: string): string {
    const folderPath = this.config.folderPath?.trim();
    if (folderPath && this.config.driveId === driveId) {
      // Only honor folderPath when explicitly targeting that drive; otherwise
      // the folder may not exist in sibling document libraries.
      const path = folderPath
        .split("/")
        .filter(Boolean)
        .map(encodeURIComponent)
        .join("/");
      return `/drives/${driveId}/root:/${path}:/delta`;
    }
    return `/drives/${driveId}/root/delta`;
  }

  /**
   * Convert a Graph driveItem into a SourceDocument, downloading content.
   * Returns null for entries we should skip (folders, deletes, oversize).
   */
  private async toSourceDocument(
    driveId: string,
    item: DriveItem,
    opts: { forceFetch?: boolean } = {},
  ): Promise<SourceDocument | null> {
    if (item.folder !== undefined) return null;
    if (item.deleted?.state) {
      this.logger.debug({ id: item.id }, "skipping deleted sharepoint item");
      return null;
    }
    if (!item.file) return null;
    if (
      typeof item.size === "number" &&
      item.size > this.config.maxFileBytes &&
      !opts.forceFetch
    ) {
      this.logger.warn(
        { id: item.id, size: item.size, max: this.config.maxFileBytes },
        "sharepoint item exceeds maxFileBytes, skipping",
      );
      return null;
    }

    const externalId = `${driveId}:${item.id}`;
    // The label is read BEFORE the content: a file whose label cannot be read,
    // or that is protected, is refused by the gate whatever it contains, so
    // its bytes are never downloaded. Anything else the gate decides.
    const fileLabel = this.readFileLabels
      ? await readFileLabel(this.graph, driveId, item.id, {
          tenantId: this.labelTenantId,
          log: this.logger,
        })
      : undefined;
    if (
      fileLabel?.status === "unreadable" ||
      fileLabel?.status === "protected"
    ) {
      this.logger.warn(
        {
          id: item.id,
          labelStatus: fileLabel.status,
          reason: fileLabel.reason,
          marker: "sharepoint.file_label_refused",
        },
        "sharepoint file label could not be used; the gate will refuse this file",
      );
    }
    // The access list is read separately from the content: an unreadable one
    // still ingests the file, hidden (zero entries) until a refresh reads it.
    const acl = this.readPermissions
      ? await this.readItemAcl(driveId, item.id)
      : undefined;
    const skipContent =
      fileLabel?.status === "unreadable" || fileLabel?.status === "protected";
    const { bytes, contentType } = skipContent
      ? { bytes: Buffer.alloc(0), contentType: item.file.mimeType ?? "" }
      : await this.graph.getBytes(
          `/drives/${driveId}/items/${item.id}/content`,
        );

    const path = itemPath(item);

    return {
      externalId,
      title: item.name ?? externalId,
      modifiedAt: item.lastModifiedDateTime ?? new Date().toISOString(),
      mimeType: item.file.mimeType ?? contentType,
      content: bytes,
      metadata: {
        title: item.name,
        url: item.webUrl,
        path: path || undefined,
        mimeType: item.file.mimeType ?? contentType,
        sizeBytes: typeof item.size === "number" ? item.size : bytes.length,
        createdAt: item.createdDateTime,
        modifiedAt: item.lastModifiedDateTime,
        author:
          item.lastModifiedBy?.user?.displayName ??
          item.createdBy?.user?.displayName,
        extra: {
          siteId: this.config.siteId,
          driveId,
          itemId: item.id,
        },
      },
      ...(fileLabel ? { fileLabel } : {}),
      ...(acl ? { acl } : {}),
    };
  }
}

/** Library-relative path of a drive item, e.g. "/Clients/Smith/notes.pdf". */
function itemPath(item: DriveItem): string {
  return item.parentReference?.path
    ? `${item.parentReference.path.replace(/^\/drive\/root:?/, "")}/${item.name ?? ""}`.replace(
        /\/+/g,
        "/",
      )
    : (item.name ?? "");
}
