import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import pg from "pg";
import { isDocumentReadableBy } from "./acl-enforcement.js";
import { createDb, type Db } from "./client.js";
import { replaceDocumentAcl } from "./document-acl.js";
import { upsertDocument } from "./document-upsert.js";
import { EMBEDDING_COLUMN_DIMENSIONS } from "./embedding-dimensions.js";
import { hybridSearch, type HybridSearchOptions } from "./hybrid-search.js";
import { appendPolicyVersion, createLabel } from "./labels.js";
import { applyMigrations } from "./migrate.js";
import { createSource } from "./queries.js";

/**
 * DB-backed: per-document ACL enforcement is an SQL predicate inside both
 * hybrid-search CTEs, the final SELECT and the fetch-by-id check. Skipped
 * without TEST_DATABASE_URL; runs in a database of its own.
 *
 * Every "can see" assertion is paired with an identity that sees none of the
 * document-mode rows (packages/db/AGENTS.md, Review Focus 3).
 */
const URL = process.env.TEST_DATABASE_URL;
const maybe = URL ? describe : describe.skip;

const PROVIDER = "test";
const MODEL = "acl-enforcement";
const U1 = "user:11111111-1111-1111-1111-111111111111";
const U2 = "user:22222222-2222-2222-2222-222222222222";
const G1 = "group:33333333-3333-3333-3333-333333333333";
const T1 = "tenant:44444444-4444-4444-4444-444444444444";

/** Unit vector along one axis, nudged toward axis 0 by `closeness`. */
function vector(axis: number, closeness = 0): number[] {
  const v = new Array<number>(EMBEDDING_COLUMN_DIMENSIONS).fill(0);
  v[axis] = 1;
  v[0] = closeness;
  return v;
}
const QUERY_VECTOR = vector(0, 1);

maybe("per-document ACL enforcement (live Postgres)", () => {
  const dbName = `acl_enforce_live_${randomUUID().slice(0, 8)}`;
  let admin: pg.Client;
  let db: Db;
  let close: () => Promise<void>;
  let labelId: string;
  let sourceId: string;
  const doc: Record<"open" | "user" | "group" | "zero", string> = {
    open: "",
    user: "",
    group: "",
    zero: "",
  };

  const addDocument = async (
    sid: string,
    externalId: string,
    chunks: { text: string; embedding: number[] }[],
  ) => {
    const { id } = await upsertDocument(
      db,
      {
        sourceId: sid,
        externalId,
        title: externalId,
        mimeType: "text/plain",
        contentHash: externalId,
        metadata: {},
        markdown: "x",
        labelId,
        gateLabelIds: [labelId],
      },
      { neverAllowLabels: [] },
    );
    const rows = chunks.map(
      (c, i) => sql`(${id}::uuid, ${i}, ${`${externalId}-${i}`}, ${c.text}, 2,
        ${"[" + c.embedding.join(",") + "]"}::vector, ${PROVIDER}, ${MODEL})`,
    );
    await db.execute(sql`
      INSERT INTO chunks (document_id, ordinal, hash, text, token_count,
                          embedding, embedding_provider, embedding_model)
      VALUES ${sql.join(rows, sql`, `)}`);
    return id;
  };

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new globalThis.URL(URL!);
    url.pathname = `/${dbName}`;
    await applyMigrations(url.toString());
    ({ db, close } = createDb(url.toString()));

    // An unlabelled document is never served, so every document gets a label
    // the current policy allows.
    const created = await createLabel(db, {
      name: "Open",
      rank: 0,
      externalId: null,
      exposeSourceUrl: false,
      description: null,
      createdBy: "tester",
    });
    if (created.status !== "ok") throw new Error("label: " + created.status);
    labelId = created.label.id;
    await appendPolicyVersion(db, {
      allowedLabelIds: [labelId],
      identifierEscalationLabelId: labelId,
      termEscalationLabelId: labelId,
      actor: "tester",
      reason: "allow open",
    });

    sourceId = (
      await createSource(db, { kind: "sharepoint", name: "acl", config: {} })
    ).id;
    const one = (axis: number) => [
      { text: "alpha quarterly report", embedding: vector(axis, 0.5) },
    ];
    doc.open = await addDocument(sourceId, "open", one(1));
    doc.user = await addDocument(sourceId, "user", one(2));
    doc.group = await addDocument(sourceId, "group", one(3));
    doc.zero = await addDocument(sourceId, "zero", one(4));
    await replaceDocumentAcl(db, doc.user, {
      kind: "resolved",
      principals: [U1],
    });
    await replaceDocumentAcl(db, doc.group, {
      kind: "resolved",
      principals: [G1],
    });
    await replaceDocumentAcl(db, doc.zero, {
      kind: "unreadable",
      reason: "permissions_http_403",
    });
  }, 60_000);

  afterAll(async () => {
    await close?.();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  const search = (
    aclPrincipals: readonly string[] | null,
    extra: Partial<HybridSearchOptions> = {},
  ) =>
    hybridSearch(db, {
      query: "alpha",
      queryEmbedding: QUERY_VECTOR,
      topK: 20,
      embeddingProvider: PROVIDER,
      embeddingModel: MODEL,
      enforcedSourceIds: [sourceId],
      aclPrincipals,
      neverAllowLabels: [],
      ...extra,
    });

  const visible = async (aclPrincipals: readonly string[] | null) =>
    [
      ...new Set((await search(aclPrincipals)).map((r) => r.document.id)),
    ].sort();

  const readable = async (aclPrincipals: readonly string[] | null) => {
    const out: string[] = [];
    for (const id of Object.values(doc)) {
      if (await isDocumentReadableBy(db, id, aclPrincipals)) out.push(id);
    }
    return out.sort();
  };

  it("user principal sees the document granted to it", async () => {
    const expected = [doc.open, doc.user].sort();
    expect(await visible([U1])).toEqual(expected);
    expect(await readable([U1])).toEqual(expected);
  });

  it("another user sees nothing", async () => {
    // Nothing of the document-mode rows; the source-mode document only.
    expect(await visible([U2])).toEqual([doc.open]);
    expect(await readable([U2])).toEqual([doc.open]);
  });

  it("group principal sees a group-granted document", async () => {
    const expected = [doc.open, doc.group].sort();
    expect(await visible([U2, G1])).toEqual(expected);
    expect(await readable([U2, G1])).toEqual(expected);
    // Paired: the user grant does not carry the group's document.
    expect(await visible([U1])).not.toContain(doc.group);
  });

  it("scope without subject never matches document-mode rows", async () => {
    // A scoped caller with no subject resolves to aclPrincipals: [].
    expect(await visible([])).toEqual([doc.open]);
    expect(await readable([])).toEqual([doc.open]);
  });

  it("admin (null) sees document-mode rows", async () => {
    const all = Object.values(doc).sort();
    expect(await visible(null)).toEqual(all);
    expect(await readable(null)).toEqual(all);
  });

  it("zero-entry document is visible to no scoped caller", async () => {
    const everyone = [U1, U2, G1, T1];
    expect(await visible(everyone)).not.toContain(doc.zero);
    expect(await isDocumentReadableBy(db, doc.zero, everyone)).toBe(false);
    // Paired: it exists and the admin reads it.
    expect(await isDocumentReadableBy(db, doc.zero, null)).toBe(true);
  });

  it("a missing document is readable by no scoped caller", async () => {
    expect(await isDocumentReadableBy(db, randomUUID(), [U1])).toBe(false);
    expect(await isDocumentReadableBy(db, randomUUID(), [])).toBe(false);
  });

  describe("dense and sparse pools are filtered before LIMIT", () => {
    let poolSource: string;
    let visibleDocs: string[];

    beforeAll(async () => {
      poolSource = (
        await createSource(db, { kind: "sharepoint", name: "pool", config: {} })
      ).id;
      // 20 hidden chunks, each closer to the query vector and denser in the
      // query term than any of the 5 visible ones.
      const hiddenChunks = Array.from({ length: 20 }, (_, i) => ({
        text: "zephyr zephyr zephyr zephyr hidden",
        embedding: vector(10 + i, 5),
      }));
      const hidden = await addDocument(poolSource, "hidden", hiddenChunks);
      await replaceDocumentAcl(db, hidden, {
        kind: "resolved",
        principals: [U2],
      });
      const granted = await addDocument(
        poolSource,
        "granted",
        Array.from({ length: 3 }, (_, i) => ({
          text: "zephyr visible granted",
          embedding: vector(40 + i, 0.1),
        })),
      );
      await replaceDocumentAcl(db, granted, {
        kind: "resolved",
        principals: [U1],
      });
      const open = await addDocument(
        poolSource,
        "open-pool",
        Array.from({ length: 2 }, (_, i) => ({
          text: "zephyr visible open",
          embedding: vector(50 + i, 0.1),
        })),
      );
      visibleDocs = [granted, open];
    });

    const poolSearch = (extra: Partial<HybridSearchOptions>) =>
      search([U1], {
        topK: 5,
        // Pool = topK: a post-LIMIT filter would leave nothing.
        candidatePoolMultiplier: 1,
        enforcedSourceIds: [poolSource],
        ...extra,
      });

    it("dense arm returns topK visible chunks", async () => {
      // No lexeme matches, so every hit comes from the dense arm.
      const results = await poolSearch({ query: "qqxz" });
      expect(results).toHaveLength(5);
      for (const r of results) expect(visibleDocs).toContain(r.document.id);
    });

    it("sparse arm returns topK visible chunks", async () => {
      // No chunk carries this model, so every hit comes from the sparse arm.
      const results = await poolSearch({
        query: "zephyr",
        embeddingModel: "no-such-model",
      });
      expect(results).toHaveLength(5);
      for (const r of results) expect(visibleDocs).toContain(r.document.id);
    });

    it("paired: the admin's top 5 are all the hidden chunks", async () => {
      const results = await search(null, {
        query: "qqxz",
        topK: 5,
        candidatePoolMultiplier: 1,
        enforcedSourceIds: [poolSource],
      });
      expect(results).toHaveLength(5);
      for (const r of results) expect(visibleDocs).not.toContain(r.document.id);
    });
  });
});
