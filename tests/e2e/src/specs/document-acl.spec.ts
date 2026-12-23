import { randomUUID } from "node:crypto";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import { sql } from "drizzle-orm";
import pino from "pino";
import { signInternalScopeToken } from "@rag/core";
import {
  createSource,
  getSource,
  setSourcePermissionEnforcement,
  type Db,
} from "@rag/db";
import { handleRefreshAcls, type WorkerDeps } from "@rag/worker";
import { FakeGenerator, FakeObjectStore } from "@rag/test-fixtures";
import { ensureTestLabel, openTestDb, truncateAll } from "../helpers/db.js";
import { buildTestApi, type TestInject } from "../helpers/api.js";
import { buildTestMcp } from "../helpers/mcp.js";
import { runOneIngestion } from "../helpers/ingestion.js";
import {
  createFakeAclTarget,
  IDENTITIES,
  INITIAL_READERS,
  type AclCase,
  type AclFidelityTarget,
  type Identity,
} from "../helpers/acl-fidelity.js";
import { createLiveAclTarget } from "../helpers/acl-fidelity-live.js";
import { TEST_INTERNAL_SCOPE_SECRET } from "../env.js";

/**
 * Access-list fidelity suite (Task B7, the Phase 2 gate for D-39).
 *
 * A SharePoint source with permission enforcement on is ingested through the
 * REAL connector (Graph permissions mapping and site-group expansion) and the
 * real pipeline into real Postgres, and every read path is asserted for every
 * identity: POST /search, POST /ask (citations and the generator's context),
 * GET /documents/:id, GET /documents/:id/download and the MCP get_document
 * tool. Caller groups come from the REAL Graph group resolver and its cache.
 *
 * By default the tenant is the in-memory fake (`fakes/fake-m365-tenant.ts`):
 * hermetic, with a clock the suite controls. `E2E_ACL_TARGET=live` points the
 * same assertions at a real site (`helpers/acl-fidelity-live.ts`; UNVERIFIED,
 * never run here). Every "can see" is paired with an identity that sees
 * nothing.
 */

const live = process.env.E2E_ACL_TARGET === "live";
const target: AclFidelityTarget = live
  ? createLiveAclTarget()
  : createFakeAclTarget();
/** A live run waits out the real group cache window (30 s) and Graph. */
const TIMEOUT = live ? 600_000 : 60_000;
/** Not in the directory at all: Graph answers 404 for it. */
const STRANGER = randomUUID();
const NO_INFO = /do not contain enough information/i;

interface Observation {
  searched: Set<string>;
  cited: Set<string>;
  context: Set<string>;
  fetched: Set<string>;
  downloaded: Set<string>;
  viaMcp: Set<string>;
  answer: string;
  generatorCalled: boolean;
}

const sorted = (s: Iterable<string>): string[] => [...s].sort();

describe("E2E: access-list fidelity (SharePoint document ACLs)", () => {
  let db: Db;
  let closeDb: () => Promise<void>;
  let inject: TestInject;
  let closeApi: () => Promise<void>;
  let sourceId: string;
  const generator = new FakeGenerator();
  const store = new FakeObjectStore(new Map());
  /** Case → ingested document id. */
  const docIds = new Map<AclCase, string>();
  /** Who may read each case NOW; mutations below update it. */
  const readers = new Map<AclCase, Set<Identity>>();

  const cases = (): AclCase[] => [...docIds.keys()];
  const doc = (c: AclCase): string => {
    const id = docIds.get(c);
    if (!id) throw new Error(`case ${c} was not ingested`);
    return id;
  };
  const expectedFor = (who: Identity): string[] =>
    sorted(
      cases()
        .filter((c) => readers.get(c)!.has(who))
        .map(doc),
    );

  async function bearer(oid: string): Promise<string> {
    const token = await signInternalScopeToken(
      { sub: oid, allowedSourceIds: [sourceId] },
      TEST_INTERNAL_SCOPE_SECRET,
    );
    return `Bearer ${token}`;
  }

  async function searchIds(oid: string): Promise<Set<string>> {
    const res = await inject({
      method: "POST",
      url: "/search",
      headers: { authorization: await bearer(oid) },
      payload: { query: target.query, topK: 50 },
    });
    expect(res.statusCode).toBe(200);
    const { results } = res.json() as {
      results: { document: { id: string } }[];
    };
    return new Set(results.map((r) => r.document.id));
  }

  /** Every read path, for one caller, over every ingested document. */
  async function observe(oid: string): Promise<Observation> {
    const authorization = await bearer(oid);
    const searched = await searchIds(oid);

    const before = generator.calls.length;
    const ask = await inject({
      method: "POST",
      url: "/ask",
      headers: { authorization },
      payload: { question: target.query, topK: 30 },
    });
    expect(ask.statusCode).toBe(200);
    const asked = ask.json() as {
      answer: string;
      citations: { documentId: string }[];
    };
    const calls = generator.calls.slice(before);

    const fetched = new Set<string>();
    const downloaded = new Set<string>();
    const viaMcp = new Set<string>();
    const mcp = await buildTestMcp({
      db,
      authorization,
      groupResolver: target.groupResolver,
    });
    try {
      for (const id of docIds.values()) {
        const got = await inject({
          method: "GET",
          url: `/documents/${id}`,
          headers: { authorization },
        });
        // A document the caller may not read is indistinguishable from a
        // missing one: 404, never 403.
        if (got.statusCode === 200) fetched.add(id);
        else expect(got.statusCode).toBe(404);

        const dl = await inject({
          method: "GET",
          url: `/documents/${id}/download`,
          headers: { authorization },
        });
        if (dl.statusCode === 200) downloaded.add(id);
        else expect(dl.statusCode).toBe(404);

        const tool = await mcp.client.callTool({
          name: "get_document",
          arguments: { documentId: id },
        });
        if (!tool.isError) viaMcp.add(id);
      }
    } finally {
      await mcp.close();
    }

    return {
      searched,
      cited: new Set(asked.citations.map((c) => c.documentId)),
      context: new Set(calls.flatMap((c) => c.contextDocumentIds)),
      fetched,
      downloaded,
      viaMcp,
      answer: asked.answer,
      generatorCalled: calls.length > 0,
    };
  }

  /** The caller reads exactly its expected documents, on every path. */
  async function expectReadsExactly(who: Identity): Promise<void> {
    const expected = expectedFor(who);
    const seen = await observe(target.oids[who]);
    expect(sorted(seen.searched), `${who} /search`).toEqual(expected);
    expect(sorted(seen.fetched), `${who} GET /documents/:id`).toEqual(expected);
    expect(sorted(seen.downloaded), `${who} download`).toEqual(expected);
    expect(sorted(seen.viaMcp), `${who} MCP get_document`).toEqual(expected);
    expectAnswerWithin(who, seen, expected);
  }

  /** /ask: the model saw, and the answer cites, only readable documents. */
  function expectAnswerWithin(
    who: Identity | "stranger",
    seen: Observation,
    expected: string[],
  ): void {
    const allowed = new Set(expected);
    for (const id of seen.context) {
      expect(allowed.has(id), `${who}: /ask context held ${id}`).toBe(true);
    }
    for (const id of seen.cited) {
      expect(allowed.has(id), `${who}: /ask cited ${id}`).toBe(true);
    }
    if (expected.length > 0) {
      expect(seen.cited.size, `${who}: /ask cites something`).toBeGreaterThan(
        0,
      );
    } else {
      expect(seen.generatorCalled, `${who}: generator called`).toBe(false);
      expect(seen.cited.size).toBe(0);
      expect(seen.answer).toMatch(NO_INFO);
    }
  }

  async function expectSeesNothing(
    oid: string,
    who: Identity | "stranger",
  ): Promise<void> {
    const seen = await observe(oid);
    expect(sorted(seen.searched), `${who} /search`).toEqual([]);
    expect(sorted(seen.fetched), `${who} GET /documents/:id`).toEqual([]);
    expect(sorted(seen.downloaded), `${who} download`).toEqual([]);
    expect(sorted(seen.viaMcp), `${who} MCP get_document`).toEqual([]);
    expectAnswerWithin(who, seen, []);
  }

  /** The scheduled refresh, as the worker runs it for one source. */
  async function refreshAcls(): Promise<Record<string, unknown>> {
    const lines: Record<string, unknown>[] = [];
    const logger = pino(
      { level: "info" },
      { write: (line: string) => void lines.push(JSON.parse(line)) },
    );
    const deps = {
      db,
      logger,
      makeConnector: (s: { config: Record<string, unknown> }) =>
        target.connector(s.config),
    } as unknown as WorkerDeps;
    await handleRefreshAcls(
      {
        id: `e2e-acl-refresh-${randomUUID()}`,
        data: { sourceId },
      } as unknown as Parameters<typeof handleRefreshAcls>[0],
      deps,
    );
    const summary = lines.find((l) => l.marker === "acl.refresh.summary");
    expect(summary?.outcome).toBe("completed");
    return summary!;
  }

  beforeAll(async () => {
    const handle = openTestDb();
    db = handle.db;
    closeDb = handle.close;
    await truncateAll(db);

    sourceId = (
      await createSource(db, {
        kind: "sharepoint",
        name: "acl-fidelity",
        config: target.sourceConfig,
        labelId: await ensureTestLabel(db),
        labelSource: "declared",
      })
    ).id;
    // The single writer of enforcePermissions (B1/B5); the endpoint itself is
    // covered by permission-enforcement.spec.ts.
    await setSourcePermissionEnforcement(db, sourceId, true);
    const source = await getSource(db, sourceId);
    expect(source?.config.enforcePermissions).toBe(true);

    await runOneIngestion(db, sourceId, target.connector(source!.config), {
      objectStore: store,
    });

    const rows = await db.execute<{ id: string; external_id: string }>(
      sql`SELECT id, external_id FROM documents WHERE source_id = ${sourceId}`,
    );
    const byExternal = new Map(rows.rows.map((r) => [r.external_id, r.id]));
    for (const [c, externalId] of Object.entries(target.externalIds) as [
      AclCase,
      string,
    ][]) {
      const id = byExternal.get(externalId);
      expect(id, `${c} was ingested`).toBeDefined();
      docIds.set(c, id!);
      readers.set(c, new Set(INITIAL_READERS[c]));
    }
    expect(byExternal.size).toBe(docIds.size);
  }, TIMEOUT);

  // A fresh API per test: each test observes every path for every identity,
  // past one minute's per-caller rate-limit budget. The group resolver (and
  // its cache) is the target's, so it outlives the rebuild.
  beforeEach(async () => {
    const api = await buildTestApi({
      db,
      generator,
      groupResolver: target.groupResolver,
      objectStore: store,
    });
    inject = api.inject;
    closeApi = api.close;
  });

  afterEach(async () => {
    await closeApi?.();
  });

  afterAll(async () => {
    await closeDb?.();
  });

  it(
    "user sees only documents granted to them or their groups across /search, /ask, get_document and download",
    async () => {
      // Direct grant, Entra group, people link and site group, each with the
      // tenant-wide grant on top; never the organization link or a document
      // whose permissions could not be read.
      for (const who of ["alice", "bob", "carol"] as const) {
        expect(expectedFor(who).length).toBeGreaterThan(0);
        await expectReadsExactly(who);
      }
      // Paired: a guest in the same directory, on the same source, sees nothing.
      await expectSeesNothing(target.oids.outsider, "outsider");
    },
    TIMEOUT,
  );

  it(
    "unassigned user sees nothing",
    async () => {
      // A guest with no grants and no groups ("Everyone except external
      // users" excludes guests), and an id the directory does not know.
      expect(expectedFor("outsider")).toEqual([]);
      await expectSeesNothing(target.oids.outsider, "outsider");
      await expectSeesNothing(STRANGER, "stranger");
      // Paired: a granted reader of the same source still reads.
      expect(sorted(await searchIds(target.oids.alice))).toEqual(
        expectedFor("alice"),
      );
    },
    TIMEOUT,
  );

  it(
    "answers never cite a document the asker cannot read",
    async () => {
      for (const who of IDENTITIES) {
        const seen = await observe(target.oids[who]);
        expectAnswerWithin(who, seen, expectedFor(who));
      }
      // The organization-link and unreadable documents are in the index but
      // never reach any asker's context.
      const neverServed = cases()
        .filter((c) => readers.get(c)!.size === 0)
        .map(doc);
      expect(neverServed.length).toBeGreaterThan(0);
      const served = new Set(
        generator.calls.flatMap((c) => c.contextDocumentIds),
      );
      for (const id of neverServed) expect(served.has(id)).toBe(false);
    },
    TIMEOUT,
  );

  it(
    "revoked grant hides the document after refresh-acls",
    async () => {
      await target.revokeDirectGrant();
      await target.removeCarolFromSiteGroup();

      // Until the refresh re-reads SharePoint, the stored list still grants
      // them: revocation reaches the index through refresh-acls.
      expect((await searchIds(target.oids.alice)).has(doc("directUser"))).toBe(
        true,
      );
      expect((await searchIds(target.oids.carol)).has(doc("siteGroup"))).toBe(
        true,
      );

      const summary = await refreshAcls();
      expect(summary.documents).toBe(docIds.size);
      if (!live) {
        expect(summary.unreadable).toBe(1);
        expect(summary.unreadableReasons).toEqual({ http403: 1 });
      }

      readers.get("directUser")!.delete("alice");
      readers.get("siteGroup")!.delete("carol");
      expect(expectedFor("alice")).not.toContain(doc("directUser"));
      for (const who of ["alice", "bob", "carol"] as const) {
        await expectReadsExactly(who);
      }
      // Bob still reads the site-group document through his Entra group, and
      // the document granted to nobody stays hidden after the refresh.
      expect(expectedFor("bob")).toContain(doc("siteGroup"));
      expect(expectedFor("alice")).not.toContain(doc("organizationLink"));
      await expectSeesNothing(target.oids.outsider, "outsider");
    },
    TIMEOUT,
  );

  it(
    "group membership removal takes effect after ACL_GROUP_CACHE_SECONDS",
    async () => {
      // Start from a fresh cache entry: Alice's groups are read now.
      await target.elapse(target.groupCacheSeconds + 1);
      expect((await searchIds(target.oids.alice)).has(doc("entraGroup"))).toBe(
        true,
      );

      await target.removeAliceFromEntraGroup();

      if (target.controlsClock) {
        // Inside the window the cached membership still answers: a revoked
        // membership is served for at most ACL_GROUP_CACHE_SECONDS.
        await target.elapse(target.groupCacheSeconds - 1);
        expect(
          (await searchIds(target.oids.alice)).has(doc("entraGroup")),
        ).toBe(true);
        await target.elapse(2);
      } else {
        await target.elapse(target.groupCacheSeconds + 5);
      }

      // No refresh ran: the document's list (group:<finance>) is unchanged,
      // and Alice's membership is re-read from the directory.
      readers.get("entraGroup")!.delete("alice");
      await expectReadsExactly("alice");
      // Paired: Carol, still a member, reads it; the guest sees nothing.
      expect(expectedFor("carol")).toContain(doc("entraGroup"));
      await expectReadsExactly("carol");
      await expectSeesNothing(target.oids.outsider, "outsider");
    },
    TIMEOUT,
  );
});
