import { drizzle } from "drizzle-orm/node-postgres";
import { describe, expect, it, vi } from "vitest";
import type { Db } from "./client.js";
import {
  settleClaimedUploads,
  settleClaimedUploadsQuery,
} from "./pending-uploads.js";
import * as schema from "./schema.js";

/**
 * No live Postgres in this package: these assert the SQL the builder renders
 * (via drizzle's mock driver) and the no-op on an empty id list.
 */
const mockDb = drizzle.mock({ schema }) as unknown as Db;
const SOURCE = "11111111-1111-1111-1111-111111111111";

describe("settleClaimedUploadsQuery", () => {
  it.each(["failed", "pending"] as const)(
    "moves only this source's still-ingested rows with the given ids to %s",
    (status) => {
      const { sql, params } = settleClaimedUploadsQuery(
        mockDb,
        SOURCE,
        ["u-1", "u-2"],
        status,
      ).toSQL();

      expect(sql).toMatch(/^update "pending_uploads" set "status" = \$1/);
      expect(sql).toContain('"pending_uploads"."source_id" = $2');
      expect(sql).toContain('"pending_uploads"."status" = $3');
      expect(sql).toContain('"pending_uploads"."external_id" in ($4, $5)');
      expect(sql).toContain('returning "external_id"');
      expect(params).toEqual([status, SOURCE, "ingested", "u-1", "u-2"]);
    },
  );
});

describe("settleClaimedUploads", () => {
  it("issues no query for an empty id list", async () => {
    const update = vi.fn();
    const db = { update } as unknown as Db;
    await expect(settleClaimedUploads(db, SOURCE, [], "failed")).resolves.toBe(
      0,
    );
    expect(update).not.toHaveBeenCalled();
  });

  it("returns how many rows changed", async () => {
    const returning = vi.fn().mockResolvedValue([{ externalId: "u-1" }]);
    const db = {
      update: () => ({ set: () => ({ where: () => ({ returning }) }) }),
    } as unknown as Db;
    await expect(
      settleClaimedUploads(db, SOURCE, ["u-1", "u-2"], "pending"),
    ).resolves.toBe(1);
  });
});
