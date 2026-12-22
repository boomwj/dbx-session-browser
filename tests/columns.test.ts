import { describe, expect, test } from "bun:test";
import {
  formatCellValue,
  getAvailableColumns,
  getDefaultVisibleColumnKeys,
  moveColumn,
  nudgeColumn,
  resolveOrderedColumns,
  resolveVisibleColumnKeys,
} from "../src/db/columns";
import type { ConnectionProbe, SessionRow } from "../src/types/session";

const oracleProbe: ConnectionProbe = {
  selfId: 1,
  currentUser: "SYSTEM",
  currentDatabase: "ORCL",
  serverHost: "localhost",
  serverPort: 1521,
  oracleHasGvSession: true,
  oracleHasTransaction: true,
};

describe("Visible columns registry", () => {
  test("provides engine-specific labels and extra columns", () => {
    const oraCols = getAvailableColumns("oracle", oracleProbe);
    expect(oraCols.find((c) => c.key === "id")?.label).toBe("SID");
    expect(oraCols.some((c) => c.key === "osuser")).toBe(true);
    expect(oraCols.some((c) => c.key === "used_urec")).toBe(true);
    expect(oraCols.some((c) => c.key === "cpu_time_ms")).toBe(false);

    const mssqlCols = getAvailableColumns("sqlserver", null);
    expect(mssqlCols.find((c) => c.key === "id")?.label).toBe("SPID");
    expect(mssqlCols.some((c) => c.key === "cpu_time_ms")).toBe(true);
    expect(mssqlCols.some((c) => c.key === "osuser")).toBe(false);

    const pgCols = getAvailableColumns("postgres", null);
    expect(pgCols.find((c) => c.key === "id")?.label).toBe("PID");
    expect(pgCols.some((c) => c.key === "backend_type")).toBe(true);

    const mysqlCols = getAvailableColumns("mysql", null);
    expect(mysqlCols.find((c) => c.key === "id")?.label).toBe("Conn ID");
    expect(mysqlCols.some((c) => c.key === "command")).toBe(true);
    expect(mysqlCols.some((c) => c.key === "state")).toBe(true);

    const chCols = getAvailableColumns("clickhouse", null);
    expect(chCols.find((c) => c.key === "id")?.label).toBe("Query ID");
    expect(chCols.some((c) => c.key === "read_rows")).toBe(true);
    expect(chCols.some((c) => c.key === "read_bytes")).toBe(true);
    expect(chCols.some((c) => c.key === "memory_usage")).toBe(true);
  });

  test("omits RAC Inst and Undo columns when Oracle probe disables them", () => {
    const restricted = getAvailableColumns("oracle", {
      ...oracleProbe,
      oracleHasGvSession: false,
      oracleHasTransaction: false,
    });
    expect(restricted.some((c) => c.key === "instId")).toBe(false);
    expect(restricted.some((c) => c.key === "used_ublk")).toBe(false);
    expect(restricted.some((c) => c.key === "used_urec")).toBe(false);
  });

  test("keeps locked columns always visible and drops invalid saved keys", () => {
    const resolved = resolveVisibleColumnKeys("oracle", oracleProbe, [
      "osuser",
      "sqlId",
      "cpu_time_ms",
    ]);
    expect(resolved).toContain("statusCategory");
    expect(resolved).toContain("id");
    expect(resolved).toContain("osuser");
    expect(resolved).toContain("sqlId");
    expect(resolved).not.toContain("cpu_time_ms");
  });

  test("falls back to default visible keys when no saved preference exists", () => {
    const defaults = getDefaultVisibleColumnKeys("postgres", null);
    expect(resolveVisibleColumnKeys("postgres", null, null)).toEqual(defaults);
    expect(defaults).toContain("username");
    expect(defaults).not.toContain("xact_start");
  });

  test("formats core and extra cell values cleanly", () => {
    const row: SessionRow = {
      rowKey: "ora:1:10:123",
      engine: "oracle",
      id: 10,
      serialOrStart: "123",
      instId: 1,
      conId: 3,
      username: "HR",
      database: "HR",
      statusRaw: "ACTIVE",
      statusCategory: "active",
      isBackground: false,
      isSelf: false,
      program: "JDBC",
      clientHost: "app01",
      waitType: "User I/O",
      waitEvent: "db file sequential read",
      blockingBy: "",
      blockingIds: [],
      isBlocker: false,
      elapsedSeconds: 12,
      command: "3",
      sqlId: "abc123",
      sqlChildNumber: 0,
      sqlPreview: "SELECT 1",
      extras: { osuser: "oracle", used_urec: 42 },
    };
    expect(formatCellValue(row, "osuser")).toBe("oracle");
    expect(formatCellValue(row, "sqlId")).toBe("abc123");
    expect(formatCellValue(row, "conId")).toBe("3");
    expect(formatCellValue(row, "used_urec")).toBe("42");
    expect(formatCellValue(row, "logon_time")).toBe("-");
  });

  test("reorders columns via moveColumn, nudgeColumn, and resolveOrderedColumns", () => {
    const keys = ["statusCategory", "id", "username", "database"];
    expect(moveColumn(keys, "database", "id")).toEqual([
      "statusCategory",
      "database",
      "id",
      "username",
    ]);
    expect(moveColumn(keys, "statusCategory", "username")).toEqual([
      "id",
      "username",
      "statusCategory",
      "database",
    ]);
    expect(nudgeColumn(keys, "id", -1)).toEqual([
      "id",
      "statusCategory",
      "username",
      "database",
    ]);
    expect(nudgeColumn(keys, "statusCategory", -1)).toEqual(keys);
    expect(nudgeColumn(keys, "database", 1)).toEqual(keys);

    const ordered = resolveOrderedColumns("postgres", null, [
      "sqlPreview",
      "username",
      "nonexistent_key",
    ]);
    expect(ordered[0]?.key).toBe("sqlPreview");
    expect(ordered[1]?.key).toBe("username");
    expect(ordered.some((c) => c.key === "id")).toBe(true);
    expect(ordered.some((c) => c.key === "nonexistent_key")).toBe(false);
  });
});
