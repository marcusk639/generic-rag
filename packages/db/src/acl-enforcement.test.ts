import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { aclPredicate } from "./acl-enforcement.js";

const render = (principals: string[]) =>
  new PgDialect().sqlToQuery(sql`SELECT 1 ${aclPredicate(principals)}`);

describe("aclPredicate bind parameters", () => {
  it("binds one parameter however many principals (the 65535 bind limit)", () => {
    const many = Array.from({ length: 70_000 }, (_, i) => `user:${i}`);
    const q = render(many);
    expect(q.params).toHaveLength(1);
    expect(JSON.parse(q.params[0] as string)).toHaveLength(70_000);
  });

  it("drops duplicates and keeps values out of the SQL text", () => {
    const q = render(["user:a", "user:a", "group:b"]);
    expect(JSON.parse(q.params[0] as string)).toEqual(["user:a", "group:b"]);
    expect(q.sql).not.toContain("user:a");
  });
});
