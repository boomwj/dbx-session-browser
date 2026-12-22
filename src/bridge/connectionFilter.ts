import type { DbEngine } from "../types/session";
import { normalizeEngine, type DbxConnectionSummary } from "./dbxBridge";

export type DbTypeFilter = "all" | DbEngine;

export const ENGINE_DISPLAY_NAMES: Record<DbEngine, string> = {
  postgres: "PostgreSQL",
  oracle: "Oracle",
  sqlserver: "SQL Server",
  mysql: "MySQL / MariaDB / TiDB",
  clickhouse: "ClickHouse",
};

export function connectionEngine(conn: DbxConnectionSummary): DbEngine | null {
  return normalizeEngine(conn.dbType || conn.dialect || conn.databaseType);
}

export function isConnectionOnline(conn: DbxConnectionSummary): boolean {
  return Boolean(conn.connected || conn.isConnected);
}

export function filterAndSortConnections(
  connections: readonly DbxConnectionSummary[],
  dbTypeFilter: DbTypeFilter,
): DbxConnectionSummary[] {
  return connections
    .filter((c) => {
      if (!isConnectionOnline(c)) return false;
      const engine = connectionEngine(c);
      if (!engine) return false;
      return dbTypeFilter === "all" || engine === dbTypeFilter;
    })
    .sort((a, b) =>
      a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
    );
}

export function countConnectionsByEngine(
  connections: readonly DbxConnectionSummary[],
): Record<DbTypeFilter, number> {
  const counts: Record<DbTypeFilter, number> = {
    all: 0,
    postgres: 0,
    oracle: 0,
    sqlserver: 0,
    mysql: 0,
    clickhouse: 0,
  };
  for (const c of connections) {
    if (!isConnectionOnline(c)) continue;
    const engine = connectionEngine(c);
    if (!engine) continue;
    counts.all++;
    counts[engine]++;
  }
  return counts;
}

export function getActiveDbTypeOptions(
  connections: readonly DbxConnectionSummary[],
): Array<{ value: DbTypeFilter; label: string; count: number }> {
  const counts = countConnectionsByEngine(connections);
  const options: Array<{ value: DbTypeFilter; label: string; count: number }> = [
    { value: "all", label: `All Connected (${counts.all})`, count: counts.all },
  ];
  for (const engine of ["postgres", "oracle", "sqlserver", "mysql", "clickhouse"] as const) {
    if (counts[engine] > 0) {
      options.push({
        value: engine,
        label: `${ENGINE_DISPLAY_NAMES[engine]} (${counts[engine]})`,
        count: counts[engine],
      });
    }
  }
  return options;
}

export function pickConnectionAfterFilterChange(
  filtered: readonly DbxConnectionSummary[],
  currentConnectionId: string,
): string {
  if (currentConnectionId && filtered.some((c) => c.id === currentConnectionId)) {
    return currentConnectionId;
  }
  return filtered[0]?.id || "";
}

export function resolveContextSelection(
  connections: readonly DbxConnectionSummary[],
  targetConnectionId: string,
): { dbTypeFilter: DbTypeFilter; connectionId: string } {
  const target = connections.find((c) => c.id === targetConnectionId);
  if (!target) {
    return { dbTypeFilter: "all", connectionId: targetConnectionId };
  }
  const engine = connectionEngine(target);
  return {
    dbTypeFilter: engine ?? "all",
    connectionId: target.id,
  };
}
