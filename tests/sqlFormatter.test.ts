import { describe, expect, test } from "bun:test";
import {
  engineToFormatterLanguage,
  formatSessionSql,
} from "../src/db/sqlFormatter";

describe("SQL formatter", () => {
  test("maps engines to sql-formatter dialects", () => {
    expect(engineToFormatterLanguage("postgres")).toBe("postgresql");
    expect(engineToFormatterLanguage("oracle")).toBe("plsql");
    expect(engineToFormatterLanguage("sqlserver")).toBe("transactsql");
    expect(engineToFormatterLanguage("mysql")).toBe("mysql");
    expect(engineToFormatterLanguage("clickhouse")).toBe("sql");
    expect(engineToFormatterLanguage(null)).toBe("sql");
  });

  test("formats Oracle MERGE statement with :B1/:B2 bind variables", () => {
    const raw =
      "merge into posintimg pos using (select posrowid from prcpsdtl where flag = :B1 and dt = :B2 + 1) src on (pos.rowid = src.posrowid) when matched then update set pos.val = 1";
    const res = formatSessionSql(raw, "oracle");
    expect(res.formatted).toBe(true);
    expect(res.text).toContain("MERGE INTO");
    expect(res.text).toContain(":B1");
    expect(res.text).toContain(":B2");
    expect(res.text.split("\n").length).toBeGreaterThan(3);
  });

  test("formats PostgreSQL CTE with $1 placeholder and ::cast", () => {
    const raw = "with active_orders as (select id::text from orders where status = $1) select * from active_orders";
    const res = formatSessionSql(raw, "postgres");
    expect(res.formatted).toBe(true);
    expect(res.text).toContain("WITH");
    expect(res.text).toContain("$1");
    expect(res.text.split("\n").length).toBeGreaterThan(2);
  });

  test("formats SQL Server TOP query with @param", () => {
    const raw = "select top (10) [id], [name] from dbo.users where tenant_id = @p1 order by id desc";
    const res = formatSessionSql(raw, "sqlserver");
    expect(res.formatted).toBe(true);
    expect(res.text).toContain("SELECT");
    expect(res.text).toContain("@p1");
    expect(res.text.split("\n").length).toBeGreaterThan(2);
  });

  test("falls back safely on truncated or insufficient-privilege SQL", () => {
    const priv = formatSessionSql("<insufficient privilege>", "postgres");
    expect(priv.formatted).toBe(false);
    expect(priv.text).toBe("<insufficient privilege>");

    const truncated = "SELECT * FROM (SELECT a, b FROM 'unterminated literal";
    const res = formatSessionSql(truncated, "oracle");
    expect(res.formatted).toBe(false);
    expect(res.text).toBe(truncated);
    expect(res.warning).toBeTruthy();
  });
});
