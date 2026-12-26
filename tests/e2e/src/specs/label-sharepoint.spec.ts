import { sql } from "drizzle-orm";
import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SharePointConnector, type GraphReader } from "@rag/connectors";
import { graphEndpoints, type LabelSource } from "@rag/core";
import { appendPolicyVersion, createLabel, type Db } from "@rag/db";
import { createCustomSource, openTestDb, truncateAll } from "../helpers/db.js";
import { runOneIngestion } from "../helpers/ingestion.js";

/**
 * SharePoint file-label modes end to end: a stubbed Microsoft Graph (no live
 * calls) serves a drive whose files carry different Purview-style labels, and
 * the real connector, pipeline, catalogue and policy decide what is indexed.
 */
const GUID_OPEN = "5feba255-812e-446a-ac59-a7044ef827b5";
const GUID_RESTRICTED = "fa781fdf-68c8-43ec-ae08-c4813deb2144";
const GUID_UNKNOWN = "3937098d-df0c-4c8d-8f66-5876b57b75ba";
const TENANT = "fed495cb-8c27-41ea-8749-00b0a084bc3d";
const OTHER_TENANT = "277601b1-6094-456c-a358-95bfc99539d7";

type LabelReply = { status: number; body: unknown } | Error;
const labelled = (id: string, tenantId = TENANT): LabelReply => ({
  status: 200,
  body: { value: { labels: [{ sensitivityLabelId: id, tenantId }] } },
});

const FILES: Record<string, LabelReply> = {
  "open-file": labelled(GUID_OPEN.toUpperCase()),
  "restricted-file": labelled(GUID_RESTRICTED),
  "unknown-file": labelled(GUID_UNKNOWN),
  "foreign-file": labelled(GUID_OPEN, OTHER_TENANT),
  "unlabelled-file": { status: 200, body: { value: { labels: [] } } },
  "locked-file": {
    status: 423,
    body: { error: { code: "fileDoubleKeyEncrypted" } },
  },
  "erroring-file": { status: 503, body: undefined },
  "timeout-file": new DOMException("timed out", "TimeoutError"),
};

class StubGraph implements GraphReader {
  readonly downloads: string[] = [];
  async getJson<T>(url: string): Promise<T> {
    if (url.endsWith("/drives/d1/root/delta")) {
      return {
        value: Object.keys(FILES).map((id) => ({
          id,
          name: `${id}.txt`,
          webUrl: `https://example.sharepoint.com/${id}.txt`,
          lastModifiedDateTime: "2026-12-01T00:00:00.000Z",
          size: 64,
          file: { mimeType: "text/plain" },
          parentReference: { path: "/drive/root:/Shared" },
        })),
        "@odata.deltaLink": "https://graph.microsoft.com/v1.0/delta-done",
      } as T;
    }
    throw new Error(`StubGraph: unexpected GET ${url}`);
  }
  async getBytes(url: string) {
    this.downloads.push(url);
    return {
      bytes: Buffer.from("Harbour maintenance notes for the team."),
      contentType: "text/plain",
    };
  }
  async postAction(url: string) {
    const id = url.match(/\/items\/([^/]+)\/extractSensitivityLabels$/)?.[1];
    const reply = id ? FILES[id] : undefined;
    if (!reply) throw new Error(`StubGraph: unexpected POST ${url}`);
    if (reply instanceof Error) throw reply;
    return reply;
  }
}

describe("E2E: SharePoint file sensitivity labels (stubbed Graph)", () => {
  let db: Db;
  let close: () => Promise<void>;
  let open: string;
  let restricted: string;

  beforeAll(() => {
    ({ db, close } = openTestDb());
  });

  afterAll(async () => {
    await close();
  });

  beforeEach(async () => {
    await truncateAll(db);
    const make = async (name: string, rank: number, externalId: string) => {
      const r = await createLabel(db, {
        name,
        rank,
        externalId,
        exposeSourceUrl: false,
        description: null,
        createdBy: "e2e-admin",
      });
      if (r.status !== "ok") throw new Error(name);
      return r.label.id;
    };
    open = await make("Open", 0, GUID_OPEN);
    restricted = await make("Restricted", 30, GUID_RESTRICTED);
    await appendPolicyVersion(db, {
      allowedLabelIds: [open],
      identifierEscalationLabelId: null,
      termEscalationLabelId: null,
      actor: "e2e-admin",
      reason: "open only",
    });
  });

  async function sync(labelSource: LabelSource) {
    const sourceId = await createCustomSource(
      db,
      `sp-${labelSource}`,
      {},
      {
        labelId: open,
        labelSource,
      },
    );
    const graph = new StubGraph();
    const connector = new SharePointConnector(
      { siteId: "site", driveId: "d1" },
      {
        tenantId: TENANT,
        clientId: "c",
        auth: { kind: "secret", clientSecret: "s" },
        endpoints: graphEndpoints("commercial"),
        tokenExchangeAudience: "api://AzureADTokenExchange",
      },
      pino({ level: "silent" }),
      graph,
      {
        readFileLabels:
          labelSource === "file" || labelSource === "file-required",
      },
    );
    await runOneIngestion(db, sourceId, connector);
    const rows = await db.execute<{
      external_id: string;
      action: string;
      doc_class: string;
      rejection_reason: string | null;
    }>(sql`SELECT external_id, action, doc_class, rejection_reason
           FROM ingest_log WHERE source_id = ${sourceId}`);
    const byFile = new Map(
      rows.rows.map((r) => [r.external_id.replace(/^d1:/, ""), r]),
    );
    return { byFile, graph };
  }

  const refusal = (r: { rejection_reason: string | null } | undefined) =>
    r?.rejection_reason?.match(/^label gate refused \(([^)]+)\)/)?.[1];

  it("file mode: maps each file's own label, falls back to the declared label only for an unlabelled file, and refuses every uncertain case", async () => {
    const { byFile, graph } = await sync("file");
    expect(byFile.get("open-file")).toMatchObject({
      action: "ingested",
      doc_class: "Open",
    });
    expect(byFile.get("unlabelled-file")).toMatchObject({
      action: "ingested",
      doc_class: "Open",
    });
    expect(refusal(byFile.get("restricted-file"))).toBe("not-allowed");
    expect(byFile.get("restricted-file")?.doc_class).toBe("Restricted");
    expect(refusal(byFile.get("unknown-file"))).toBe("file-label-unknown");
    expect(refusal(byFile.get("locked-file"))).toBe("file-label-protected");
    // The Graph 423 code is audited (a token, never file content).
    expect(byFile.get("locked-file")?.rejection_reason).toContain(
      "[file label: fileDoubleKeyEncrypted]",
    );
    expect(refusal(byFile.get("foreign-file"))).toBe("file-label-unreadable");
    expect(byFile.get("foreign-file")?.rejection_reason).toContain(
      "[file label: foreignTenantLabel]",
    );
    expect(refusal(byFile.get("erroring-file"))).toBe("file-label-unreadable");
    expect(refusal(byFile.get("timeout-file"))).toBe("file-label-unreadable");
    // A file whose label could not be read or that is protected is never downloaded.
    for (const id of [
      "locked-file",
      "erroring-file",
      "timeout-file",
      "foreign-file",
    ]) {
      expect(graph.downloads.some((d) => d.includes(`/items/${id}/`))).toBe(
        false,
      );
    }
    const docs = await db.execute<{ external_id: string; label_id: string }>(
      sql`SELECT external_id, label_id FROM documents ORDER BY external_id`,
    );
    expect(docs.rows).toEqual([
      { external_id: "d1:open-file", label_id: open },
      { external_id: "d1:unlabelled-file", label_id: open },
    ]);
    expect(restricted).toBeDefined();
  });

  it("file-required mode: an unlabelled file is refused too", async () => {
    const { byFile } = await sync("file-required");
    expect(byFile.get("open-file")?.action).toBe("ingested");
    expect(refusal(byFile.get("unlabelled-file"))).toBe("file-label-missing");
  });

  it("declared mode: file labels are not read; every file gets the declared label", async () => {
    const { byFile } = await sync("declared");
    for (const id of Object.keys(FILES)) {
      expect(byFile.get(id), id).toMatchObject({
        action: "ingested",
        doc_class: "Open",
      });
    }
  });

  it("file mode on a connector that cannot read labels refuses everything", async () => {
    const sourceId = await createCustomSource(
      db,
      "sp-no-reader",
      {},
      {
        labelId: open,
        labelSource: "file",
      },
    );
    const connector = new SharePointConnector(
      { siteId: "site", driveId: "d1" },
      {
        tenantId: TENANT,
        clientId: "c",
        auth: { kind: "secret", clientSecret: "s" },
        endpoints: graphEndpoints("commercial"),
        tokenExchangeAudience: "api://AzureADTokenExchange",
      },
      pino({ level: "silent" }),
      new StubGraph(),
      { readFileLabels: false },
    );
    const result = await runOneIngestion(db, sourceId, connector);
    expect(result.chunksCreated).toBe(0);
    expect(result.documentsQuarantined).toBe(Object.keys(FILES).length);
  });
});
