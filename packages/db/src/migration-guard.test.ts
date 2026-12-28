import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  REQUIRED_CHUNK_TRIGGERS,
  REQUIRED_SEARCH_INDEXES,
} from "./required-indexes.js";

/**
 * Regression guard against the codebase's #1 fragility: the HNSW + GIN indexes
 * and the chunks_tsv_update trigger are owned by 0000_init.sql but are INVISIBLE
 * to the Drizzle model, so `drizzle-kit generate` will diff them as "removed"
 * and emit DROP statements into a new migration. Applying that silently degrades
 * retrieval with no error and no other failing test.
 *
 * This test scans every migration EXCEPT the owner (0000_init.sql) and fails if
 * any of them drops a protected object — turning that silent footgun into a
 * loud `pnpm test` failure at PR time.
 */
const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(__dirname, "..", "drizzle");

/** The migration that legitimately owns (and re-creates) the protected objects. */
const OWNER_MIGRATION = "0000_init.sql";

const PROTECTED_OBJECTS = [
  ...REQUIRED_SEARCH_INDEXES,
  ...REQUIRED_CHUNK_TRIGGERS,
] as const;

/** Match `DROP INDEX`/`DROP TRIGGER [IF EXISTS] [schema.]<name>` for a protected object. */
function dropStatementsFor(sqlText: string, objectName: string): boolean {
  const escaped = objectName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(
    `drop\\s+(index|trigger)\\s+(if\\s+exists\\s+)?("?[\\w]+"?\\.)?"?${escaped}"?`,
    "i",
  );
  return re.test(sqlText);
}

describe("drizzle migration guard — protected search objects", () => {
  it("no generated migration drops the HNSW/GIN indexes or the tsv trigger", async () => {
    const entries = await readdir(MIGRATIONS_DIR);
    const sqlFiles = entries.filter(
      (f) => f.endsWith(".sql") && f !== OWNER_MIGRATION,
    );

    const violations: string[] = [];
    for (const file of sqlFiles) {
      const text = await readFile(join(MIGRATIONS_DIR, file), "utf8");
      for (const obj of PROTECTED_OBJECTS) {
        if (dropStatementsFor(text, obj)) {
          violations.push(`${file} drops protected object "${obj}"`);
        }
      }
    }

    expect(
      violations,
      `A migration drops an object owned by ${OWNER_MIGRATION}. ` +
        `These objects are invisible to Drizzle, so "drizzle-kit generate" ` +
        `emits DROP statements for them. Remove the DROP(s) from the generated ` +
        `migration (the search indexes/trigger must survive), then re-run. ` +
        `Violations:\n${violations.join("\n")}`,
    ).toEqual([]);
  });

  it("still scans at least one non-owner migration (guard is actually wired)", async () => {
    // Sanity: if the drizzle dir layout changes and we accidentally scan
    // nothing, this catches it so the guard can't silently become a no-op.
    const entries = await readdir(MIGRATIONS_DIR);
    const nonOwner = entries.filter(
      (f) => f.endsWith(".sql") && f !== OWNER_MIGRATION,
    );
    expect(nonOwner.length).toBeGreaterThan(0);
  });
});

/**
 * Regression guard for the migration-timestamp-ordering bug (found 2026-07-06,
 * fixed 2026-07-08): drizzle-orm's migrator applies a migration only if its
 * journal `when` exceeds the single most-recently-recorded timestamp, not
 * "has this specific migration run yet." A journal entry with a `when` smaller
 * than an earlier entry's causes every migration after it to be silently
 * skipped on any environment that migrates incrementally (exactly what a
 * `preDeployCommand` running on every deploy does) — invisible on a cold
 * start against an empty database, which is why it went unnoticed twice.
 */
describe("drizzle migration guard — journal timestamp ordering", () => {
  it("every journal entry's 'when' is strictly greater than the previous entry's", async () => {
    const journalPath = join(MIGRATIONS_DIR, "meta", "_journal.json");
    const journal = JSON.parse(await readFile(journalPath, "utf8")) as {
      entries: { idx: number; tag: string; when: number }[];
    };

    const violations: string[] = [];
    for (let i = 1; i < journal.entries.length; i++) {
      const prev = journal.entries[i - 1]!;
      const curr = journal.entries[i]!;
      if (!(curr.when > prev.when)) {
        violations.push(
          `entry ${curr.idx} (${curr.tag}, when=${curr.when}) is not greater than entry ${prev.idx} (${prev.tag}, when=${prev.when})`,
        );
      }
    }

    expect(
      violations,
      `Journal entries must have strictly increasing 'when' values in file order, ` +
        `or drizzle-orm's migrator will silently skip migrations on an incremental ` +
        `apply. Check every existing entry's 'when' (not just the immediately-preceding ` +
        `one) before hand-authoring a new one. Violations:\n${violations.join("\n")}`,
    ).toEqual([]);
  });
});

/**
 * 0022 (consumer prompts) is hand-authored, so nothing generated it from the
 * schema. Pin the properties a reviewer would otherwise have to re-check by
 * eye: it is journaled directly after its predecessor with a strictly larger
 * `when`, and it is
 * additive — a new table, a partial unique index on that table, and nullable
 * audit_log columns. Nothing existing is dropped, renamed, retyped or made
 * NOT NULL, so a rollback of the app needs no rollback of the schema.
 */
describe("drizzle migration guard — 0022 consumer prompts", () => {
  const TAG = "0022_consumer_prompts";

  it("is journaled directly after the previous migration file, with a greater when", async () => {
    const journal = JSON.parse(
      await readFile(join(MIGRATIONS_DIR, "meta", "_journal.json"), "utf8"),
    ) as { entries: { idx: number; tag: string; when: number }[] };
    const i = journal.entries.findIndex((e) => e.tag === TAG);
    expect(i).toBeGreaterThan(0);
    const prev = journal.entries[i - 1]!;
    const curr = journal.entries[i]!;
    expect(curr.idx).toBe(prev.idx + 1);
    // Structural, so the next migration does not have to edit this test:
    // the predecessor is the previous migration FILE (tag number minus one),
    // not merely whatever line precedes it in the journal.
    const tagNumber = (tag: string) => Number(tag.slice(0, 4));
    expect(tagNumber(curr.tag)).toBe(tagNumber(prev.tag) + 1);
    expect(curr.when).toBeGreaterThan(prev.when);
  });

  // 0000_init is the unjournaled bootstrap, so journal idx N is tag N+1.
  it("journal idx and tag numbers are both contiguous (tag = idx + 1)", async () => {
    const journal = JSON.parse(
      await readFile(join(MIGRATIONS_DIR, "meta", "_journal.json"), "utf8"),
    ) as { entries: { idx: number; tag: string }[] };
    journal.entries.forEach((e, i) => {
      expect(e.idx, e.tag).toBe(i);
      expect(e.tag, e.tag).toMatch(/^\d{4}_/);
      expect(Number(e.tag.slice(0, 4)), e.tag).toBe(e.idx + 1);
    });
  });

  it("is additive only", async () => {
    const text = (await readFile(join(MIGRATIONS_DIR, `${TAG}.sql`), "utf8"))
      .replace(/--[^\n]*/g, " ")
      .toLowerCase();
    expect(text).not.toMatch(/\bdrop\b/);
    expect(text).not.toMatch(/\brename\b/);
    expect(text).not.toMatch(/\balter\s+column\b/);
    expect(text).not.toMatch(/\btruncate\b|\bdelete\s+from\b|\bupdate\s+"?\w/);
    // Every audit_log change is a nullable ADD COLUMN with no default.
    const auditAdds = [
      ...text.matchAll(/alter table "audit_log" add column ([^;]+);/g),
    ].map((m) => m[1]!);
    expect(auditAdds).toHaveLength(3);
    for (const add of auditAdds) {
      expect(add).not.toMatch(/not null|default/);
    }
    // The unique index is partial: history rows may repeat a consumer.
    expect(text).toMatch(
      /create unique index[^;]+"consumer_prompts"[^;]+where\s+"?revoked_at"?\s+is null/,
    );
  });
});

/**
 * 0023 is hand-authored too. It adds exactly two `audit_log` columns: `outcome`
 * must be NOT NULL with a default, or every pre-0023 row and every row from
 * code that has not deployed yet would break, and `error_code` must be nullable.
 * Nothing existing changes, so a rollback of the app needs none of the schema.
 */
describe("drizzle migration guard — 0023 audit_log outcome", () => {
  const TAG = "0023_audit_log_outcome";

  it("is journaled with a when greater than its predecessor's", async () => {
    const journal = JSON.parse(
      await readFile(join(MIGRATIONS_DIR, "meta", "_journal.json"), "utf8"),
    ) as { entries: { tag: string; when: number }[] };
    const i = journal.entries.findIndex((e) => e.tag === TAG);
    expect(i).toBeGreaterThan(0);
    expect(journal.entries[i]!.when).toBeGreaterThan(
      journal.entries[i - 1]!.when,
    );
  });

  it("only adds the two columns, with a safe default for existing rows", async () => {
    const text = (await readFile(join(MIGRATIONS_DIR, `${TAG}.sql`), "utf8"))
      .replace(/--[^\n]*/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    expect(text).toBe(
      `ALTER TABLE "audit_log" ADD COLUMN IF NOT EXISTS "outcome" text NOT NULL DEFAULT 'ok'; ` +
        `ALTER TABLE "audit_log" ADD COLUMN IF NOT EXISTS "error_code" text;`,
    );
  });

  it("separates its statements so drizzle runs them one at a time", async () => {
    const text = await readFile(join(MIGRATIONS_DIR, `${TAG}.sql`), "utf8");
    expect(text.split("--> statement-breakpoint")).toHaveLength(2);
  });
});

/**
 * 0024 is hand-authored too. It adds exactly one `audit_log` column,
 * `screened_out_count`, which must be nullable with no default: NULL is the
 * honest value for every pre-0024 row (nobody recorded whether screening ran)
 * and for a request that never reached screening, so a default would assert
 * something false. Nothing existing changes, so a rollback of the app needs
 * none of the schema.
 */
describe("drizzle migration guard — 0024 audit_log screened_out_count", () => {
  const TAG = "0024_audit_log_screened_out";

  it("is journaled as idx 23 with a when greater than its predecessor's", async () => {
    const journal = JSON.parse(
      await readFile(join(MIGRATIONS_DIR, "meta", "_journal.json"), "utf8"),
    ) as { entries: { idx: number; tag: string; when: number }[] };
    const i = journal.entries.findIndex((e) => e.tag === TAG);
    expect(i).toBeGreaterThan(0);
    expect(journal.entries[i]!.idx).toBe(23);
    expect(journal.entries[i]!.when).toBeGreaterThan(
      journal.entries[i - 1]!.when,
    );
  });

  it("only adds the one nullable column, with no default", async () => {
    const text = (await readFile(join(MIGRATIONS_DIR, `${TAG}.sql`), "utf8"))
      .replace(/--[^\n]*/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    expect(text).toBe(
      `ALTER TABLE "audit_log" ADD COLUMN IF NOT EXISTS "screened_out_count" integer;`,
    );
  });

  it("is a single statement, so it needs no statement breakpoint", async () => {
    const text = await readFile(join(MIGRATIONS_DIR, `${TAG}.sql`), "utf8");
    expect(text).not.toContain("--> statement-breakpoint");
  });
});

/**
 * 0026 replaces the A-D classes with sensitivity labels. It must be additive
 * (data_class stays for the not-yet-redeployed api), must never rewrite the
 * audit tables, and may seed only the four neutral legacy labels -- and only
 * when it upgrades a database that already has sources.
 */
describe("drizzle migration guard — 0026 sensitivity labels", () => {
  const TAG = "0026_sensitivity_labels";
  const sqlText = async () =>
    (await readFile(join(MIGRATIONS_DIR, `${TAG}.sql`), "utf8"))
      .replace(/--[^\n]*/g, " ")
      .replace(/\s+/g, " ");

  it("is journaled as idx 25 at when 1803000000000, after its predecessor", async () => {
    const journal = JSON.parse(
      await readFile(join(MIGRATIONS_DIR, "meta", "_journal.json"), "utf8"),
    ) as { entries: { idx: number; tag: string; when: number }[] };
    const i = journal.entries.findIndex((e) => e.tag === TAG);
    expect(i).toBeGreaterThan(0);
    expect(journal.entries[i]!.idx).toBe(25);
    expect(journal.entries[i]!.when).toBe(1803000000000);
    expect(journal.entries[i]!.when).toBeGreaterThan(
      journal.entries[i - 1]!.when,
    );
  });

  it("drops, renames and deletes nothing", async () => {
    const text = await sqlText();
    expect(text).not.toMatch(/\b(DROP|RENAME|TRUNCATE|DELETE)\b/i);
    expect(text).not.toMatch(/ALTER COLUMN/i);
  });

  it("never rewrites the audit tables", async () => {
    const text = await sqlText();
    expect(text).not.toMatch(/UPDATE "?(ingest_log|audit_log)"?/i);
  });

  it("seeds only the neutral legacy labels, and only when sources exist", async () => {
    const text = await sqlText();
    const seeded = [...text.matchAll(/VALUES \('([^']+)', \d+,/g)].map(
      (m) => m[1],
    );
    expect(seeded).toEqual(["legacy-a", "legacy-b", "legacy-c", "legacy-d"]);
    const guard = text.indexOf('IF NOT EXISTS (SELECT 1 FROM "sources")');
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(
      text.indexOf('INSERT INTO "sensitivity_labels"'),
    );
  });
});

describe("drizzle migration guard — 0027 protected terms", () => {
  const TAG = "0027_protected_terms";
  const sqlText = async () =>
    (await readFile(join(MIGRATIONS_DIR, `${TAG}.sql`), "utf8"))
      .replace(/--[^\n]*/g, " ")
      .replace(/\s+/g, " ");

  it("is journaled as idx 26 at when 1804000000000, after 0026", async () => {
    const journal = JSON.parse(
      await readFile(join(MIGRATIONS_DIR, "meta", "_journal.json"), "utf8"),
    ) as { entries: { idx: number; tag: string; when: number }[] };
    const i = journal.entries.findIndex((e) => e.tag === TAG);
    expect(journal.entries[i]!.idx).toBe(26);
    expect(journal.entries[i]!.when).toBe(1804000000000);
    expect(journal.entries[i - 1]!.tag).toBe("0026_sensitivity_labels");
    expect(journal.entries[i]!.when).toBeGreaterThan(
      journal.entries[i - 1]!.when,
    );
  });

  it("is additive: creates only its own tables, alters and drops nothing", async () => {
    const text = await sqlText();
    expect(text).not.toMatch(/\b(DROP|RENAME|TRUNCATE|DELETE|ALTER)\b/i);
    const created = [...text.matchAll(/CREATE TABLE "([^"]+)"/g)].map(
      (m) => m[1],
    );
    expect(created).toEqual([
      "protected_term_catalogue",
      "protected_term_lists",
      "protected_term_list_changes",
      "protected_term_variants",
    ]);
  });

  it("admits only keyed-hash tokens in the variants table", async () => {
    const text = await sqlText();
    expect(text).toContain("protected_term_variants_hashed_only");
    expect(text).toContain("'^[0-9a-f]{32}(,[0-9a-f]{32})*$'");
  });

  it("seeds no term and no list (only the catalogue version row)", async () => {
    const text = await sqlText();
    const inserts = [...text.matchAll(/INSERT INTO "([^"]+)"/g)].map(
      (m) => m[1],
    );
    expect(inserts).toEqual(["protected_term_catalogue"]);
  });
});

describe("drizzle migration guard — 0028 source prompts", () => {
  const TAG = "0028_source_prompts";

  it("is journaled as idx 27 at when 1805000000000, after 0027", async () => {
    const journal = JSON.parse(
      await readFile(join(MIGRATIONS_DIR, "meta", "_journal.json"), "utf8"),
    ) as { entries: { idx: number; tag: string; when: number }[] };
    const i = journal.entries.findIndex((e) => e.tag === TAG);
    expect(i).toBe(27);
    expect(journal.entries[i]!.idx).toBe(27);
    expect(journal.entries[i]!.when).toBe(1805000000000);
    expect(journal.entries[i - 1]!.tag).toBe("0027_protected_terms");
    expect(journal.entries[i]!.when).toBeGreaterThan(
      journal.entries[i - 1]!.when,
    );
  });

  it("is additive: one new table, one audit column, no drops or rewrites", async () => {
    const text = (await readFile(join(MIGRATIONS_DIR, `${TAG}.sql`), "utf8"))
      .replace(/--[^\n]*/g, " ")
      .replace(/\s+/g, " ");
    expect(text).not.toMatch(/\b(DROP|RENAME|TRUNCATE)\b/i);
    expect(
      [...text.matchAll(/CREATE TABLE IF NOT EXISTS "([^"]+)"/g)].map(
        (m) => m[1],
      ),
    ).toEqual(["source_prompts"]);
    expect(
      [
        ...text.matchAll(
          /ALTER TABLE "([^"]+)" ADD COLUMN IF NOT EXISTS "([^"]+)"/g,
        ),
      ].map((m) => `${m[1]}.${m[2]}`),
    ).toEqual(["audit_log.source_prompt_id"]);
    expect(text).not.toMatch(/source_prompt_id" uuid REFERENCES/i);
  });
});

describe("drizzle migration guard — 0029 document ACL", () => {
  const TAG = "0029_document_acl";

  it("is journaled as idx 28 at when 1806000000000, after 0028", async () => {
    const journal = JSON.parse(
      await readFile(join(MIGRATIONS_DIR, "meta", "_journal.json"), "utf8"),
    ) as { entries: { idx: number; tag: string; when: number }[] };
    const i = journal.entries.findIndex((e) => e.tag === TAG);
    expect(i).toBe(28);
    expect(journal.entries[i]!.idx).toBe(28);
    expect(journal.entries[i]!.when).toBe(1806000000000);
    expect(journal.entries[i - 1]!.tag).toBe("0028_source_prompts");
  });

  it("is additive: one enum, two document columns, one table, no drops", async () => {
    const text = (await readFile(join(MIGRATIONS_DIR, `${TAG}.sql`), "utf8"))
      .replace(/--[^\n]*/g, " ")
      .replace(/\s+/g, " ");
    expect(text).not.toMatch(/\b(DROP|RENAME|TRUNCATE|UPDATE)\b/i);
    expect(text).toMatch(
      /CREATE TYPE acl_mode AS ENUM \('source', 'document'\)/,
    );
    // Existing rows default to today's per-source behaviour.
    expect(text).toMatch(/acl_mode acl_mode NOT NULL DEFAULT 'source'/);
    expect([...text.matchAll(/CREATE TABLE (\w+)/g)].map((m) => m[1])).toEqual([
      "document_acl_entries",
    ]);
    expect(text).toMatch(/REFERENCES documents\(id\) ON DELETE CASCADE/);
  });
});

describe("drizzle migration guard — 0030 ACL refresh index", () => {
  const TAG = "0030_document_acl_refresh_index";

  it("is journaled as idx 29 at when 1807000000000, after 0029", async () => {
    const journal = JSON.parse(
      await readFile(join(MIGRATIONS_DIR, "meta", "_journal.json"), "utf8"),
    ) as { entries: { idx: number; tag: string; when: number }[] };
    const i = journal.entries.findIndex((e) => e.tag === TAG);
    expect(i).toBe(29);
    expect(journal.entries[i]!.idx).toBe(29);
    expect(journal.entries[i]!.when).toBe(1807000000000);
    expect(journal.entries[i - 1]!.tag).toBe("0029_document_acl");
  });

  it("is one partial index on documents and nothing else", async () => {
    const text = (await readFile(join(MIGRATIONS_DIR, `${TAG}.sql`), "utf8"))
      .replace(/--[^\n]*/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    expect(text).toBe(
      "CREATE INDEX documents_acl_refresh_idx ON documents (source_id, id) WHERE acl_mode = 'document';",
    );
  });
});

describe("drizzle migration guard — 0031 ACL revision", () => {
  const TAG = "0031_document_acl_revision";

  it("is journaled as idx 30 at when 1808000000000, after 0030", async () => {
    const journal = JSON.parse(
      await readFile(join(MIGRATIONS_DIR, "meta", "_journal.json"), "utf8"),
    ) as { entries: { idx: number; tag: string; when: number }[] };
    const i = journal.entries.findIndex((e) => e.tag === TAG);
    expect(i).toBe(30);
    expect(journal.entries[i]!.idx).toBe(30);
    expect(journal.entries[i]!.when).toBe(1808000000000);
    expect(journal.entries[i - 1]!.tag).toBe("0030_document_acl_refresh_index");
  });

  it("only adds one NOT NULL column with a default", async () => {
    const text = (await readFile(join(MIGRATIONS_DIR, `${TAG}.sql`), "utf8"))
      .replace(/--[^\n]*/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    expect(text).toBe(
      "ALTER TABLE documents ADD COLUMN acl_revision bigint NOT NULL DEFAULT 0;",
    );
  });
});

describe("drizzle migration guard — 0032 ACL written-at", () => {
  const TAG = "0032_document_acl_written_at";

  it("is journaled as idx 31 at when 1809000000000, after 0031", async () => {
    const journal = JSON.parse(
      await readFile(join(MIGRATIONS_DIR, "meta", "_journal.json"), "utf8"),
    ) as { entries: { idx: number; tag: string; when: number }[] };
    const i = journal.entries.findIndex((e) => e.tag === TAG);
    expect(i).toBe(31);
    expect(journal.entries[i]!.idx).toBe(31);
    expect(journal.entries[i]!.when).toBe(1809000000000);
    expect(journal.entries[i - 1]!.tag).toBe("0031_document_acl_revision");
  });

  it("only adds one nullable timestamptz column", async () => {
    const text = (await readFile(join(MIGRATIONS_DIR, `${TAG}.sql`), "utf8"))
      .replace(/--[^\n]*/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    expect(text).toBe(
      "ALTER TABLE documents ADD COLUMN acl_written_at timestamptz;",
    );
  });
});

describe("drizzle migration guard — 0033 audit source prompt ids", () => {
  const TAG = "0033_audit_log_source_prompt_ids";

  it("is journaled as idx 32 at when 1810000000000, after 0032", async () => {
    const journal = JSON.parse(
      await readFile(join(MIGRATIONS_DIR, "meta", "_journal.json"), "utf8"),
    ) as { entries: { idx: number; tag: string; when: number }[] };
    const i = journal.entries.findIndex((e) => e.tag === TAG);
    expect(i).toBe(32);
    expect(journal.entries[i]!.idx).toBe(32);
    expect(journal.entries[i]!.when).toBe(1810000000000);
    expect(journal.entries[i - 1]!.tag).toBe("0032_document_acl_written_at");
  });

  it("only adds one nullable uuid[] audit column, with no foreign key", async () => {
    const text = (await readFile(join(MIGRATIONS_DIR, `${TAG}.sql`), "utf8"))
      .replace(/--[^\n]*/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    expect(text).toBe(
      'ALTER TABLE "audit_log" ADD COLUMN IF NOT EXISTS "source_prompt_ids" uuid[];',
    );
  });
});

describe("drizzle migration guard — 0034 graph tables", () => {
  const TAG = "0034_graph_tables";
  const sqlText = async () =>
    (await readFile(join(MIGRATIONS_DIR, `${TAG}.sql`), "utf8"))
      .replace(/--[^\n]*/g, " ")
      .replace(/\s+/g, " ")
      .trim();

  it("is journaled as idx 33 at when 1811000000000, last, after 0033", async () => {
    const journal = JSON.parse(
      await readFile(join(MIGRATIONS_DIR, "meta", "_journal.json"), "utf8"),
    ) as { entries: { idx: number; tag: string; when: number }[] };
    const i = journal.entries.findIndex((e) => e.tag === TAG);
    expect(i).toBe(journal.entries.length - 1);
    expect(journal.entries[i]!.idx).toBe(33);
    expect(journal.entries[i]!.when).toBe(1811000000000);
    expect(journal.entries[i - 1]!.tag).toBe(
      "0033_audit_log_source_prompt_ids",
    );
  });

  it("only creates the four graph tables and touches no existing table", async () => {
    const text = await sqlText();
    const created = [...text.matchAll(/CREATE TABLE (\w+)/g)].map((m) => m[1]);
    expect(created).toEqual([
      "graph_nodes",
      "graph_edges",
      "graph_evidence",
      "graph_build_state",
    ]);
    const statements = text
      .split(";")
      .map((t) => t.trim())
      .filter(Boolean);
    for (const st of statements) expect(st).toMatch(/^CREATE (TABLE|INDEX) /);
    expect(text).not.toMatch(/CREATE EXTENSION/i);
  });

  it("restricts deletes under evidence and cascades only from documents", async () => {
    const text = await sqlText();
    const cascades = [
      ...text.matchAll(/REFERENCES (\w+)\(id\) ON DELETE CASCADE/g),
    ].map((m) => m[1]);
    expect(cascades).toEqual(["documents", "documents"]);
    expect(
      text.match(/REFERENCES graph_\w+\(id\) ON DELETE RESTRICT/g),
    ).toHaveLength(4);
  });
});
