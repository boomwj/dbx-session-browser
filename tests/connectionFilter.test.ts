import { describe, expect, test } from "bun:test";
import {
  countConnectionsByEngine,
  filterAndSortConnections,
  getActiveDbTypeOptions,
  pickConnectionAfterFilterChange,
  resolveContextSelection,
} from "../src/bridge/connectionFilter";
import type { DbxConnectionSummary } from "../src/bridge/dbxBridge";

function conn(
  id: string,
  name: string,
  dbType: string,
  connected: boolean,
): DbxConnectionSummary {
  return {
    id,
    name,
    dbType,
    dialect: dbType,
    connected,
    isConnected: connected,
    readOnly: false,
  };
}

const sampleConnections: DbxConnectionSummary[] = [
  conn("r1", "Cache Redis", "redis", true),
  conn("o2", "Zeta Oracle", "oracle", false),
  conn("p1", "Beta PG", "postgres", false),
  conn("p2", "Alpha PG", "postgres", true),
  conn("o1", "Alpha Oracle", "oracle", true),
  conn("m1", "Local SQLite", "sqlite", true),
  conn("s1", "Prod MSSQL", "sqlserver", true),
];

describe("Connection DB Type filter & sorting", () => {
  test("counts only connected supported engines and excludes offline or unsupported types", () => {
    expect(countConnectionsByEngine(sampleConnections)).toEqual({
      all: 3,
      postgres: 1,
      oracle: 1,
      sqlserver: 1,
      mysql: 0,
      clickhouse: 0,
    });
  });

  test("getActiveDbTypeOptions includes MySQL family and ClickHouse only when connected", () => {
    const withNew = [
      ...sampleConnections,
      conn("my1", "Prod MariaDB", "mariadb", true),
      conn("ch1", "Analytics CH", "clickhouse", true),
    ];
    const opts = getActiveDbTypeOptions(withNew);
    expect(opts.map((o) => o.value)).toEqual(["all", "postgres", "oracle", "sqlserver", "mysql", "clickhouse"]);
    expect(opts.find((o) => o.value === "mysql")?.count).toBe(1);
    expect(opts.find((o) => o.value === "clickhouse")?.count).toBe(1);
  });

  test("filters to connected connections by DB Type and sorts alphabetically by name", () => {
    const allSorted = filterAndSortConnections(sampleConnections, "all");
    expect(allSorted.map((c) => c.id)).toEqual(["o1", "p2", "s1"]);

    const oraSorted = filterAndSortConnections(sampleConnections, "oracle");
    expect(oraSorted.map((c) => c.id)).toEqual(["o1"]);

    const pgSorted = filterAndSortConnections(sampleConnections, "postgres");
    expect(pgSorted.map((c) => c.id)).toEqual(["p2"]);
  });

  test("preserves current connection on filter change when still matching, else picks first match", () => {
    const ora = filterAndSortConnections(sampleConnections, "oracle");
    expect(pickConnectionAfterFilterChange(ora, "o1")).toBe("o1");
    expect(pickConnectionAfterFilterChange(ora, "p2")).toBe("o1");
    expect(pickConnectionAfterFilterChange([], "p2")).toBe("");
  });

  test("syncs DB Type filter when opened via connection context menu", () => {
    expect(resolveContextSelection(sampleConnections, "s1")).toEqual({
      dbTypeFilter: "sqlserver",
      connectionId: "s1",
    });
    expect(resolveContextSelection(sampleConnections, "r1")).toEqual({
      dbTypeFilter: "all",
      connectionId: "r1",
    });
  });
});
