import { describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import {
  ADMIN_SCOPE,
  DENY_ALL_SCOPE,
  type AuthorizationScope,
} from "@rag/core";
import type { Db } from "./client.js";
import {
  isGraphDenyAll,
  resolveGraphVisibility,
  servableDocumentFilter,
  visibleEdgeCondition,
  visibleEvidenceExists,
  visibleEvidenceFrom,
  visibleNodeExists,
  type GraphVisibility,
} from "./graph-visibility.js";

const dialect = new PgDialect();
const render = (vis: GraphVisibility) =>
  dialect.sqlToQuery(
    sql`SELECT 1 FROM documents doc WHERE true ${servableDocumentFilter(vis)}`,
  );

const A = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const C = "cccccccc-cccc-cccc-cccc-cccccccccccc";
const U1 = "user:11111111-1111-1111-1111-111111111111";
const ADMIN_VIS: GraphVisibility = {
  enforcedSourceIds: null,
  aclPrincipals: null,
  excludedLabelIds: [],
};

/** A Db that fails the test if any query runs. */
const noQueryDb = {
  execute: () => {
    throw new Error("unexpected query");
  },
} as unknown as Db;

describe("servableDocumentFilter", () => {
  it("admin visibility adds no source or ACL restriction", () => {
    const q = render(ADMIN_VIS);
    expect(q.sql).not.toContain("source_id IN");
    expect(q.sql).not.toContain("acl_mode");
  });

  it("a scoped visibility filters by its sources", () => {
    const q = render({
      enforcedSourceIds: [A, B],
      aclPrincipals: [U1],
      excludedLabelIds: [],
    });
    expect(q.sql).toContain("doc.source_id IN ($1::uuid, $2::uuid)");
    expect(q.params.slice(0, 2)).toEqual([A, B]);
  });

  it("principals [] restricts to source-mode documents", () => {
    const q = render({
      enforcedSourceIds: [A],
      aclPrincipals: [],
      excludedLabelIds: [],
    });
    expect(q.sql).toContain("doc.acl_mode = 'source'");
    expect(q.sql).not.toContain("document_acl_entries");
  });

  it("listed principals also admit document-mode rows that name one of them", () => {
    const q = render({
      enforcedSourceIds: [A],
      aclPrincipals: [U1],
      excludedLabelIds: [],
    });
    expect(q.sql).toContain("document_acl_entries");
    expect(q.params).toContain(JSON.stringify([U1]));
  });

  it("the label and lifecycle filters are always present", () => {
    for (const vis of [
      ADMIN_VIS,
      { enforcedSourceIds: [A], aclPrincipals: [], excludedLabelIds: [C] },
    ]) {
      const q = render(vis);
      expect(q.sql).toContain("doc.lifecycle_status = 'active'");
      expect(q.sql).toContain("doc.quarantined_at IS NULL");
      expect(q.sql).toContain("doc.gate_label_ids");
    }
    expect(
      render({
        enforcedSourceIds: null,
        aclPrincipals: null,
        excludedLabelIds: [C],
      }).params,
    ).toContain(C);
  });

  it("an empty source list filters out every document, never none", () => {
    const q = render({
      enforcedSourceIds: [],
      aclPrincipals: [],
      excludedLabelIds: [],
    });
    expect(q.sql).toContain("AND false");
  });
});

describe("visibleEvidenceExists", () => {
  it("joins evidence to its document and applies the filter", () => {
    const q = dialect.sqlToQuery(
      sql`SELECT 1 FROM graph_nodes n WHERE ${visibleEvidenceExists(sql`ge.node_id = n.id`, { enforcedSourceIds: [A], aclPrincipals: [], excludedLabelIds: [] })}`,
    );
    expect(q.sql).toContain("EXISTS");
    expect(q.sql).toContain("FROM graph_evidence ge");
    expect(q.sql).toContain("JOIN documents doc ON doc.id = ge.document_id");
    expect(q.sql).toContain("ge.node_id = n.id");
    expect(q.sql).toContain("doc.source_id IN");
  });
});

describe("visibleEvidenceExists with a compound target", () => {
  it("keeps an OR target inside parentheses so every arm is filtered", () => {
    const q = dialect.sqlToQuery(
      sql`SELECT 1 WHERE ${visibleEvidenceExists(sql`ge.node_id = n.id OR ge.edge_id = e.id`, { enforcedSourceIds: [A], aclPrincipals: [], excludedLabelIds: [] })}`,
    );
    expect(q.sql).toMatch(
      /WHERE \(ge\.node_id = n\.id OR ge\.edge_id = e\.id\)\s+AND doc\.lifecycle_status/,
    );
  });
});

describe("isGraphDenyAll", () => {
  it("an empty source list is deny-all", () => {
    expect(
      isGraphDenyAll({
        enforcedSourceIds: [],
        aclPrincipals: [],
        excludedLabelIds: [],
      }),
    ).toBe(true);
    expect(isGraphDenyAll(ADMIN_VIS)).toBe(false);
    expect(
      isGraphDenyAll({
        enforcedSourceIds: [A],
        aclPrincipals: [],
        excludedLabelIds: [],
      }),
    ).toBe(false);
  });
});

describe("resolveGraphVisibility", () => {
  const scoped: AuthorizationScope = {
    enforcedSourceIds: [A, B],
    aclPrincipals: [U1],
  };

  it("takes sources and principals from the scope", async () => {
    expect(await resolveGraphVisibility(noQueryDb, scoped, [])).toEqual({
      enforcedSourceIds: [A, B],
      aclPrincipals: [U1],
      excludedLabelIds: [],
    });
    expect(await resolveGraphVisibility(noQueryDb, ADMIN_SCOPE, [])).toEqual(
      ADMIN_VIS,
    );
    expect(
      (
        await resolveGraphVisibility(
          noQueryDb,
          { enforcedSourceIds: [A], aclPrincipals: null },
          [],
        )
      ).aclPrincipals,
    ).toEqual([]);
  });

  it("a requested source pick narrows the scope", async () => {
    const pick = async (scope: AuthorizationScope, ids: string[]) =>
      (await resolveGraphVisibility(noQueryDb, scope, [], ids))
        .enforcedSourceIds;
    expect(await pick(scoped, [A])).toEqual([A]);
    expect(await pick(scoped, [C])).toEqual([]);
    expect(await pick(scoped, [A, C])).toEqual([A]);
    expect(await pick(ADMIN_SCOPE, [A])).toEqual([A]);
    expect(await pick(DENY_ALL_SCOPE, [A])).toEqual([]);
  });

  it("an admin pick narrows sources and keeps the ACL off, as retrieval does", async () => {
    expect(
      await resolveGraphVisibility(noQueryDb, ADMIN_SCOPE, [], [A]),
    ).toEqual({
      enforcedSourceIds: [A],
      aclPrincipals: null,
      excludedLabelIds: [],
    });
    expect(
      (await resolveGraphVisibility(noQueryDb, ADMIN_SCOPE, [], []))
        .enforcedSourceIds,
    ).toEqual([]);
    expect(
      (await resolveGraphVisibility(noQueryDb, DENY_ALL_SCOPE, []))
        .enforcedSourceIds,
    ).toEqual([]);
    expect(
      await resolveGraphVisibility(
        noQueryDb,
        { enforcedSourceIds: [A, B], aclPrincipals: null },
        [],
        [B],
      ),
    ).toEqual({
      enforcedSourceIds: [B],
      aclPrincipals: [],
      excludedLabelIds: [],
    });
  });

  it("drops malformed and duplicate picks, so a bad id reads as missing, not as an error", async () => {
    expect(
      (
        await resolveGraphVisibility(
          noQueryDb,
          ADMIN_SCOPE,
          [],
          [A, "not-a-uuid", A],
        )
      ).enforcedSourceIds,
    ).toEqual([A]);
    expect(
      (await resolveGraphVisibility(noQueryDb, ADMIN_SCOPE, [], ["x'; DROP"]))
        .enforcedSourceIds,
    ).toEqual([]);
    expect(
      (await resolveGraphVisibility(noQueryDb, scoped, [], [A, A]))
        .enforcedSourceIds,
    ).toEqual([A]);
  });

  it("resolves never-allow label names to ids", async () => {
    const db = {
      execute: async () => ({
        rows: [
          { id: C, name: "Secret" },
          { id: A, name: "Open" },
        ],
      }),
    } as unknown as Db;
    expect(
      (await resolveGraphVisibility(db, scoped, [" secret "])).excludedLabelIds,
    ).toEqual([C]);
  });
});

describe("one rule per graph item", () => {
  const vis: GraphVisibility = {
    enforcedSourceIds: [A],
    aclPrincipals: ["u"],
    excludedLabelIds: [],
  };
  const text = (q: ReturnType<typeof sql>) =>
    dialect.sqlToQuery(sql`SELECT 1 WHERE ${q}`).sql;
  const count = (s: string, part: string) => s.split(part).length - 1;

  it("a node needs visible evidence of its own", () => {
    const s = text(visibleNodeExists(sql`n.id`, vis));
    expect(s).toContain("(ge.node_id = n.id)");
    expect(count(s, "doc.source_id IN")).toBe(1);
    expect(count(s, "document_acl_entries")).toBe(1);
  });

  it("an edge needs visible evidence and both endpoints visible", () => {
    const s = text(visibleEdgeCondition(sql`e`, vis));
    expect(s).toContain("(ge.edge_id = e.id)");
    expect(s).toContain("(ge.node_id = e.src_node_id)");
    expect(s).toContain("(ge.node_id = e.dst_node_id)");
    expect(count(s, "FROM graph_evidence ge")).toBe(3);
    expect(count(s, "doc.source_id IN")).toBe(3);
    expect(count(s, "doc.lifecycle_status = 'active'")).toBe(3);
  });

  it("citations come only from documents that pass every filter", () => {
    const s = dialect.sqlToQuery(
      sql`SELECT ge.id ${visibleEvidenceFrom(sql`ge.node_id = n.id`, vis)}`,
    ).sql;
    expect(s).toMatch(
      /FROM graph_evidence ge\s+JOIN documents doc ON doc\.id = ge\.document_id\s+WHERE \(ge\.node_id = n\.id\)/,
    );
    for (const part of [
      "doc.lifecycle_status = 'active'",
      "doc.source_id IN",
      "doc.quarantined_at IS NULL",
      "document_acl_entries",
    ])
      expect(s).toContain(part);
  });
});
