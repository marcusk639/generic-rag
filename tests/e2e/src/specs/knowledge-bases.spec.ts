import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { createSource, type Db } from "@rag/db";
import { FakeConnector, FakeGenerator, plainTextDoc } from "@rag/test-fixtures";
import { ensureTestLabel, openTestDb, truncateAll } from "../helpers/db.js";
import { buildTestApi } from "../helpers/api.js";
import { runOneIngestion } from "../helpers/ingestion.js";

/**
 * Several knowledge bases on one deployment, against real Postgres. The HR
 * agent's knowledge base mixes a SharePoint site and a Google Drive folder;
 * the payroll agent's holds one other source. Both agents hold credentials
 * that could read every source. Asked at the same time, each agent retrieves
 * only from its own knowledge base, each source's prompt reaches the model
 * for the passages from that source, and the audit row records every source
 * prompt composed.
 */
const PROMPT_ADMIN = "e2e-kb-prompt-admin-token";
const HR_AGENT = "e2e-kb-hr-agent-token";
const PAYROLL_AGENT = "e2e-kb-payroll-agent-token";
const QUESTION = "What is the policy on laptops and expenses?";

describe("E2E: concurrent knowledge bases", () => {
  let db: Db;
  let closeDb: () => Promise<void>;
  let app: FastifyInstance;
  let closeApi: () => Promise<void>;
  let generator: FakeGenerator;
  const ids = { sharepoint: "", drive: "", payroll: "" };

  const call = (
    token: string,
    method: "POST" | "PUT",
    url: string,
    payload: object,
  ) =>
    app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${token}` },
      payload,
    });

  async function auditRow(answerId: string) {
    for (let i = 0; i < 50; i++) {
      const res = await db.execute<{
        consumer_id: string | null;
        source_prompt_id: string | null;
        source_prompt_ids: string[] | null;
        system_prompt_sha256: string | null;
      }>(
        sql`SELECT consumer_id, source_prompt_id, source_prompt_ids, system_prompt_sha256
            FROM audit_log WHERE answer_id = ${answerId}`,
      );
      if (res.rows[0]) return res.rows[0];
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`no audit row for ${answerId}`);
  }

  async function source(
    kind: "sharepoint" | "gdrive" | "custom",
    name: string,
    text: string,
  ) {
    const row = await createSource(db, {
      kind,
      name,
      config: {},
      labelId: await ensureTestLabel(db),
      labelSource: "declared",
    });
    await runOneIngestion(
      db,
      row.id,
      new FakeConnector([
        plainTextDoc({ externalId: `${name}-1`, title: name, text }),
      ]),
    );
    return row.id;
  }

  beforeAll(async () => {
    ({ db, close: closeDb } = openTestDb());
    await truncateAll(db);
    ids.sharepoint = await source(
      "sharepoint",
      "hr-sharepoint",
      "Laptop policy: laptops are requested by the hiring manager and expenses are approved by HR.",
    );
    ids.drive = await source(
      "gdrive",
      "hr-drive",
      "Expenses policy: laptop accessories are expenses claimed through the HR drive form.",
    );
    ids.payroll = await source(
      "custom",
      "payroll",
      "Payroll policy: laptop stipends and expenses are paid on the monthly payroll run.",
    );

    generator = new FakeGenerator();
    const everything = [ids.sharepoint, ids.drive, ids.payroll];
    const harness = await buildTestApi({
      db,
      generator,
      configure: (c) => ({
        ...c,
        api: {
          ...c.api,
          principals: [
            {
              token: PROMPT_ADMIN,
              allowedSourceIds: [],
              isAdmin: true,
              canManagePrompts: true,
              label: "e2e kb admin",
            },
            {
              token: HR_AGENT,
              allowedSourceIds: everything,
              consumerId: "hr-agent",
            },
            {
              token: PAYROLL_AGENT,
              allowedSourceIds: everything,
              consumerId: "payroll-agent",
            },
          ],
        },
        auth: {
          ...c.auth,
          knowledgeBases: {
            "hr-agent": [ids.sharepoint, ids.drive],
            "payroll-agent": [ids.payroll],
          },
        },
      }),
    });
    app = harness.app;
    closeApi = harness.close;
  });

  afterAll(async () => {
    await closeApi();
    await closeDb();
  });

  it("each agent answers only from its own knowledge base, with each source's prompt", async () => {
    const promptIds: Record<string, string> = {};
    for (const [key, text] of [
      ["sharepoint", "Cite the SharePoint page title."],
      ["drive", "Name the Drive form to use."],
      ["payroll", "Quote the payroll run date."],
    ] as const) {
      const put = await call(
        PROMPT_ADMIN,
        "PUT",
        `/admin/sources/${ids[key]}/prompts/generation-system`,
        { content: text },
      );
      expect(put.statusCode).toBe(200);
      promptIds[key] = put.json<{ id: string }>().id;
    }

    const [hr, payroll] = await Promise.all([
      call(HR_AGENT, "POST", "/ask", { question: QUESTION }),
      call(PAYROLL_AGENT, "POST", "/ask", { question: QUESTION }),
    ]);
    expect(hr.statusCode).toBe(200);
    expect(payroll.statusCode).toBe(200);

    const byConsumer = new Map(
      generator.calls.map((c) => [
        c.contextSourceIds.includes(ids.payroll) ? "payroll" : "hr",
        c,
      ]),
    );
    const hrCall = byConsumer.get("hr")!;
    const payrollCall = byConsumer.get("payroll")!;

    expect(new Set(hrCall.contextSourceIds)).toEqual(
      new Set([ids.sharepoint, ids.drive]),
    );
    expect(new Set(payrollCall.contextSourceIds)).toEqual(
      new Set([ids.payroll]),
    );

    expect(new Set(hrCall.systemPrompt.knowledgeBaseSourceIds)).toEqual(
      new Set([ids.sharepoint, ids.drive]),
    );
    expect(hrCall.systemPrompt.text).toContain(
      "Cite the SharePoint page title.",
    );
    expect(hrCall.systemPrompt.text).toContain("Name the Drive form to use.");
    expect(hrCall.systemPrompt.text).not.toContain(
      "Quote the payroll run date.",
    );
    expect(payrollCall.systemPrompt.knowledgeBaseSourceIds).toEqual([
      ids.payroll,
    ]);
    expect(payrollCall.systemPrompt.text).not.toContain("SharePoint");

    const retrievedSources = hr
      .json<{ retrieved: { document: { sourceId: string } }[] }>()
      .retrieved.map((r) => r.document.sourceId);
    expect(retrievedSources.length).toBeGreaterThan(0);
    expect(retrievedSources).not.toContain(ids.payroll);

    const hrRow = await auditRow(hr.json<{ answerId: string }>().answerId);
    expect(hrRow.consumer_id).toBe("hr-agent");
    expect(new Set(hrRow.source_prompt_ids)).toEqual(
      new Set([promptIds.sharepoint, promptIds.drive]),
    );
    expect(hrRow.source_prompt_id).toBeNull();
    expect(hrRow.system_prompt_sha256).toBe(hrCall.systemPrompt.sha256);

    const payrollRow = await auditRow(
      payroll.json<{ answerId: string }>().answerId,
    );
    expect(payrollRow).toMatchObject({
      consumer_id: "payroll-agent",
      source_prompt_id: promptIds.payroll,
      source_prompt_ids: [promptIds.payroll],
    });
  });

  it("a source named outside the agent's knowledge base retrieves nothing", async () => {
    const res = await call(HR_AGENT, "POST", "/search", {
      query: "payroll run",
      sourceIds: [ids.payroll],
    });
    expect(res.statusCode).toBe(200);
    expect(res.json<{ results: unknown[] }>().results).toEqual([]);
  });
});
