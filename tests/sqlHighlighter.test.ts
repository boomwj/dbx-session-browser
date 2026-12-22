import { describe, expect, test } from "bun:test";
import { highlightSqlTokens } from "../src/db/sqlHighlighter";

describe("SQL syntax highlighter", () => {
  test("tokenizes keywords, strings, numbers, comments, and bind variables", () => {
    const sql =
      "SELECT /* active */ id, 'O''Reilly' AS name FROM users WHERE id = :B1 AND tenant = $1 AND age > 18 -- tail";
    const tokens = highlightSqlTokens(sql);
    expect(tokens.map((t) => t.text).join("")).toBe(sql);

    expect(tokens.some((t) => t.type === "keyword" && t.text === "SELECT")).toBe(true);
    expect(tokens.some((t) => t.type === "comment" && t.text === "/* active */")).toBe(true);
    expect(tokens.some((t) => t.type === "string" && t.text === "'O''Reilly'")).toBe(true);
    expect(tokens.some((t) => t.type === "bind" && t.text === ":B1")).toBe(true);
    expect(tokens.some((t) => t.type === "bind" && t.text === "$1")).toBe(true);
    expect(tokens.some((t) => t.type === "number" && t.text === "18")).toBe(true);
    expect(tokens.some((t) => t.type === "comment" && t.text === "-- tail")).toBe(true);
  });

  test("handles @@SPID and @param SQL Server tokens", () => {
    const sql = "SELECT @@SPID WHERE id = @p1";
    const tokens = highlightSqlTokens(sql);
    expect(tokens.some((t) => t.type === "bind" && t.text === "@@SPID")).toBe(true);
    expect(tokens.some((t) => t.type === "bind" && t.text === "@p1")).toBe(true);
  });

  test("handles SQL Server [bracket] identifiers without leaking keywords or comments", () => {
    const sql = "SELECT [SELECT], [col--1], [O'Reilly] FROM [dbo].[Order Details]";
    const tokens = highlightSqlTokens(sql, "sqlserver");
    expect(tokens.map((t) => t.text).join("")).toBe(sql);
    expect(tokens.filter((t) => t.type === "keyword").map((t) => t.text)).toEqual(["SELECT", "FROM"]);
    expect(tokens.some((t) => t.type === "comment")).toBe(false);
  });

  test("handles PostgreSQL ::type casts as operator rather than bind variable", () => {
    const sql = "SELECT id::text, payload::jsonb FROM events WHERE id = $1";
    const tokens = highlightSqlTokens(sql, "postgres");
    expect(tokens.filter((t) => t.type === "bind").map((t) => t.text)).toEqual(["$1"]);
    expect(tokens.filter((t) => t.type === "operator" && t.text === "::").length).toBe(2);
  });

  test("treats backslash as literal in Oracle/PG/MSSQL strings and escape in MySQL/ClickHouse", () => {
    const sql = "SELECT 'C:\\temp\\' FROM t WHERE id = 1";
    const oraTokens = highlightSqlTokens(sql, "oracle");
    expect(oraTokens.some((t) => t.type === "keyword" && t.text === "FROM")).toBe(true);

    const mysqlTokens = highlightSqlTokens("SELECT 'it\\'s ok' FROM t", "mysql");
    expect(mysqlTokens.some((t) => t.type === "string" && t.text === "'it\\'s ok'")).toBe(true);
    expect(mysqlTokens.some((t) => t.type === "keyword" && t.text === "FROM")).toBe(true);
  });

  test("returns plain token for oversized SQL without crashing", () => {
    const huge = "SELECT ".repeat(10_000);
    const tokens = highlightSqlTokens(huge);
    expect(tokens).toEqual([{ type: "plain", text: huge }]);
  });
});
