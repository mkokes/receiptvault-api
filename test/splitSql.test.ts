import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { splitSql } from "../scripts/splitSql.ts";

describe("splitSql", () => {
  it("splits on semicolons and drops comments and empty statements", () => {
    expect(splitSql("-- header\nSELECT 1; ;\n/* block; */ SELECT 2;")).toEqual([
      "SELECT 1",
      "SELECT 2",
    ]);
  });

  it("keeps semicolons inside strings, quoted identifiers, and dollar quotes", () => {
    const sql = [
      "INSERT INTO t VALUES ('a;b', 'it''s; fine');",
      'SELECT 1 AS "odd;name";',
      "CREATE FUNCTION f() RETURNS int AS $fn$ BEGIN RETURN 1; END; $fn$ LANGUAGE plpgsql;",
      "SELECT $$x;y$$",
    ].join("\n");
    expect(splitSql(sql)).toEqual([
      "INSERT INTO t VALUES ('a;b', 'it''s; fine')",
      'SELECT 1 AS "odd;name"',
      "CREATE FUNCTION f() RETURNS int AS $fn$ BEGIN RETURN 1; END; $fn$ LANGUAGE plpgsql",
      "SELECT $$x;y$$",
    ]);
  });

  it("does not treat -- inside a string as a comment", () => {
    expect(splitSql("SELECT '--not a comment'; SELECT 2")).toEqual([
      "SELECT '--not a comment'",
      "SELECT 2",
    ]);
  });

  it("throws on an unterminated string", () => {
    expect(() => splitSql("SELECT 'oops")).toThrow(/Unterminated/);
  });

  it("splits the initial migration into its statements", async () => {
    const source = await readFile(new URL("../migrations/001_initial_schema.sql", import.meta.url), "utf8");
    const statements = splitSql(source);
    expect(statements[0]).toBe("CREATE EXTENSION IF NOT EXISTS pg_trgm");
    expect(statements.filter((s) => s.startsWith("CREATE TABLE"))).toHaveLength(5);
    expect(statements.filter((s) => s.startsWith("CREATE INDEX"))).toHaveLength(6);
  });
});
