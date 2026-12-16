import { createHash } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import pino from "pino";
import {
  getProtectedTermCatalogueVersion,
  loadActiveProtectedTerms,
  type Db,
} from "@rag/db";
import { buildContentScreen, createProtectedTermHasher } from "@rag/runtime";
import type { ContentScreen } from "@rag/core";
import { FakeConnector, plainTextDoc } from "@rag/test-fixtures";
import {
  createCustomSource,
  ensureTestLabel,
  openTestDb,
  truncateAll,
} from "../helpers/db.js";
import { buildTestApi, type TestInject } from "../helpers/api.js";
import { runOneIngestion } from "../helpers/ingestion.js";

/**
 * SCREEN_PROVIDER=protected-terms end to end against a real database: a list
 * imported over the admin API is hashed before it is stored, a running screen
 * picks it up without a restart, and the ingest gate escalates or refuses a
 * document containing a listed term according to the label policy configured
 * through the label admin API. The plaintext term never reaches a
 * protected-term row or the ingest log.
 */
const TERMS_ADMIN = "e2e-terms-admin-token";
const LABEL_ADMIN = "e2e-terms-label-admin-token";
const KEY = createHash("sha256").update("e2e-protected-terms").digest("hex");
/** Synthetic sentinel term: never a real name. */
const SENTINEL = "Quorvandel Brightspire";
const SENTINEL_RE = /quorvandel|brightspire/i;
const DOC_TEXT = `Planning notes. The kickoff with ${SENTINEL} moved to Tuesday.`;
const CLEAN_TEXT = "Planning notes. The kickoff moved to Tuesday.";

describe("E2E: protected-term lists (SCREEN_PROVIDER=protected-terms)", () => {
  let db: Db;
  let closeDb: () => Promise<void>;
  let inject: TestInject;
  let closeApi: () => Promise<void>;
  let screen: ContentScreen;

  beforeAll(async () => {
    ({ db, close: closeDb } = openTestDb());
    const api = await buildTestApi({
      db,
      protectedTermHasher: createProtectedTermHasher(KEY),
      configure: (c) => ({
        ...c,
        api: {
          ...c.api,
          principals: [
            {
              token: TERMS_ADMIN,
              allowedSourceIds: [],
              isAdmin: true,
              canManageProtectedTerms: true,
              label: "terms-ops",
            },
            {
              token: LABEL_ADMIN,
              allowedSourceIds: [],
              isAdmin: true,
              canManageLabels: true,
              label: "labels-ops",
            },
          ],
        },
      }),
    });
    inject = api.inject;
    closeApi = api.close;
  });

  beforeEach(async () => {
    await truncateAll(db);
    await db.execute(sql`
      TRUNCATE TABLE protected_term_variants, protected_term_list_changes,
        protected_term_lists RESTART IDENTITY CASCADE`);
    await db.execute(
      sql`UPDATE protected_term_catalogue SET version = version + 1`,
    );
    // Built from the EMPTY catalogue, exactly as a worker would boot: the
    // lists imported below must reach it without a restart.
    screen = await buildContentScreen(
      {
        provider: "protected-terms",
        listKey: KEY,
        timeoutMs: 10_000,
        ingestMode: "enforce",
      },
      pino({ level: "silent" }),
      {
        protectedTerms: {
          version: () => getProtectedTermCatalogueVersion(db),
          load: () => loadActiveProtectedTerms(db),
        },
      },
    );
  });

  afterAll(async () => {
    // Leave no list behind for later specs.
    await db.execute(sql`
      TRUNCATE TABLE protected_term_variants, protected_term_list_changes,
        protected_term_lists RESTART IDENTITY CASCADE`);
    await closeApi();
    await closeDb();
  });

  const as = (token: string) => ({ authorization: `Bearer ${token}` });

  async function createLabel(name: string, rank: number): Promise<string> {
    const res = await inject({
      method: "POST",
      url: "/admin/labels",
      headers: as(LABEL_ADMIN),
      payload: { name, rank },
    });
    expect(res.statusCode, res.body).toBe(201);
    return (res.json() as { id: string }).id;
  }

  async function policy(allowed: string[], termEscalation: string | null) {
    const res = await inject({
      method: "POST",
      url: "/admin/label-policy",
      headers: as(LABEL_ADMIN),
      payload: {
        allowedLabelIds: allowed,
        identifierEscalationLabelId: null,
        termEscalationLabelId: termEscalation,
        reason: "e2e protected terms",
      },
    });
    expect(res.statusCode, res.body).toBe(201);
  }

  async function importInto(
    listId: string,
    csv: string,
    columns = "Display Name",
    mode: "append" | "replace" = "replace",
  ) {
    const boundary = "----e2e-protected-terms";
    const field = (k: string, v: string) =>
      `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`;
    const payload =
      field("columns", columns) +
      field("mode", mode) +
      field("reason", "e2e import") +
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="t.csv"\r\nContent-Type: text/csv\r\n\r\n${csv}\r\n` +
      `--${boundary}--\r\n`;
    return inject({
      method: "POST",
      url: `/admin/protected-term-lists/${listId}/import`,
      headers: {
        ...as(TERMS_ADMIN),
        "content-type": `multipart/form-data; boundary=${boundary}`,
      },
      payload,
    });
  }

  async function importList(csv: string, columns = "Display Name") {
    const created = await inject({
      method: "POST",
      url: "/admin/protected-term-lists",
      headers: as(TERMS_ADMIN),
      payload: { name: "E2E clients", reason: "e2e setup" },
    });
    expect(created.statusCode, created.body).toBe(201);
    const listId = (created.json() as { id: string }).id;
    return { listId, res: await importInto(listId, csv, columns) };
  }

  const doc = (text: string, externalId: string) =>
    new FakeConnector([plainTextDoc({ externalId, title: externalId, text })]);

  async function ingestLog(sourceId: string) {
    return (
      await db.execute<{
        action: string;
        label_id: string | null;
        rejection_reason: string | null;
      }>(sql`SELECT action, label_id, rejection_reason
             FROM ingest_log WHERE source_id = ${sourceId}
             ORDER BY created_at`)
    ).rows;
  }

  /** Every protected-term row, and the ingest log, as text. */
  async function storedText(): Promise<string> {
    const rows = await db.execute(sql`
      SELECT row_to_json(t)::text AS j FROM protected_term_lists t
      UNION ALL SELECT row_to_json(t)::text FROM protected_term_list_changes t
      UNION ALL SELECT row_to_json(t)::text FROM protected_term_variants t
      UNION ALL SELECT row_to_json(t)::text FROM ingest_log t`);
    return rows.rows.map((r) => String((r as { j: string }).j)).join("\n");
  }

  it("imports a list, the running screen picks it up, and a hit escalating to a refused label is refused", async () => {
    const open = await ensureTestLabel(db);
    const restricted = await createLabel("Restricted", 50);
    await policy([open], restricted);
    const sourceId = await createCustomSource(db, "pt-refused");

    // Before the import the screen has no entries: the document is clean.
    expect(screen.namesEnabled).toBe(false);
    expect(await screen.screen(DOC_TEXT)).toEqual([]);

    const { res } = await importList(
      `Display Name,Owner\n"${SENTINEL}",someone\n`,
    );
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ entries: 1, dropped: 0 });
    expect((res.json() as { added: number }).added).toBeGreaterThan(0);
    expect(res.body).not.toMatch(SENTINEL_RE);

    const result = await runOneIngestion(db, sourceId, doc(DOC_TEXT, "d1"), {
      contentScreen: screen,
    });
    expect(screen.namesEnabled).toBe(true);
    expect(result).toBeDefined();
    const docs = await db.execute<{ n: string }>(
      sql`SELECT count(*)::text AS n FROM documents`,
    );
    expect(docs.rows[0]?.n).toBe("0");
    expect(await ingestLog(sourceId)).toEqual([
      expect.objectContaining({
        action: "blocked",
        label_id: restricted,
      }),
    ]);

    expect(await storedText()).not.toMatch(SENTINEL_RE);
  });

  it("a hit escalating to an allowed label is indexed under it; a clean document keeps its label", async () => {
    const open = await ensureTestLabel(db);
    const internal = await createLabel("Internal", 40);
    await policy([open, internal], internal);
    const sourceId = await createCustomSource(db, "pt-allowed");
    const { res } = await importList(`Display Name\n"${SENTINEL}"\n`);
    expect(res.statusCode, res.body).toBe(200);

    await runOneIngestion(db, sourceId, doc(DOC_TEXT, "hit"), {
      contentScreen: screen,
    });
    await runOneIngestion(db, sourceId, doc(CLEAN_TEXT, "clean"), {
      contentScreen: screen,
    });
    const rows = (
      await db.execute<{ external_id: string; label_id: string }>(
        sql`SELECT external_id, label_id FROM documents ORDER BY external_id`,
      )
    ).rows;
    expect(rows).toEqual([
      { external_id: "clean", label_id: open },
      { external_id: "hit", label_id: internal },
    ]);
  });

  it("with no term escalation label configured, a hit refuses the document", async () => {
    const open = await ensureTestLabel(db);
    await policy([open], null);
    const sourceId = await createCustomSource(db, "pt-no-escalation");
    expect(
      (await importList(`Display Name\n"${SENTINEL}"\n`)).res.statusCode,
    ).toBe(200);
    await runOneIngestion(db, sourceId, doc(DOC_TEXT, "d1"), {
      contentScreen: screen,
    });
    expect((await ingestLog(sourceId))[0]?.rejection_reason).toContain(
      "no-term-escalation-label",
    );
  });

  it("retiring the list stops the screen from matching the term on its next call", async () => {
    const { listId, res } = await importList(`Display Name\n"${SENTINEL}"\n`);
    expect(res.statusCode).toBe(200);
    expect(await screen.screen(DOC_TEXT)).not.toEqual([]);
    const retired = await inject({
      method: "POST",
      url: `/admin/protected-term-lists/${listId}/retire`,
      headers: as(TERMS_ADMIN),
      payload: { reason: "e2e retire" },
    });
    expect(retired.statusCode, retired.body).toBe(200);
    expect(await screen.screen(DOC_TEXT)).toEqual([]);
    const history = await inject({
      method: "GET",
      url: `/admin/protected-term-lists/${listId}/changes`,
      headers: as(TERMS_ADMIN),
    });
    expect(
      (
        history.json() as { changes: { action: string; actor: string }[] }
      ).changes.map((c) => [c.action, c.actor]),
    ).toEqual([
      ["create", "terms-ops"],
      ["replace", "terms-ops"],
      ["retire", "terms-ops"],
    ]);
    expect(await storedText()).not.toMatch(SENTINEL_RE);
  });

  it("a replace naming a misspelled column is refused and leaves the live terms in force", async () => {
    const { listId, res } = await importList(
      `Display Name,Code Name\n"${SENTINEL}",Bluefin\n`,
      "Display Name,Code Name",
    );
    expect(res.statusCode, res.body).toBe(200);
    const before = await loadActiveProtectedTerms(db);
    const refused = await importInto(
      listId,
      `Display Name,Code Name\n"Other Person",Redfin\n`,
      "Display Name,Codename",
      "replace",
    );
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error.message).toContain("Codename");
    expect(refused.body).not.toMatch(SENTINEL_RE);
    expect(await loadActiveProtectedTerms(db)).toEqual(before);
    expect((await screen.screen(DOC_TEXT)).map((h) => h.category)).toEqual([
      "protected-term",
    ]);
  });

  it("a list hashed under another key makes the running screen fail closed", async () => {
    const { res } = await importList(`Display Name\n"${SENTINEL}"\n`);
    expect(res.statusCode).toBe(200);
    await db.execute(sql`
      UPDATE protected_term_lists SET key_id = 'ffffffffffffffff'`);
    await db.execute(
      sql`UPDATE protected_term_catalogue SET version = version + 1`,
    );
    expect((await screen.screen(CLEAN_TEXT)).map((h) => h.category)).toEqual([
      "screen-failed",
    ]);
  });
});
