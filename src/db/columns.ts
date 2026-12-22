import type { ConnectionProbe, DbEngine, SessionRow } from "../types/session";

export type DetailDockMode = "bottom" | "right" | "hidden";

export interface GridColumnDef {
  key: string;
  label: string;
  engines?: DbEngine[];
  defaultVisible: boolean;
  locked?: boolean;
  mono?: boolean;
  truncate?: boolean;
  sortable?: boolean;
  requiresRac?: boolean;
  requiresOracleTx?: boolean;
}

export const GRID_COLUMNS: readonly GridColumnDef[] = [
  // Core columns
  { key: "statusCategory", label: "Status", defaultVisible: true, locked: true, sortable: true },
  { key: "id", label: "ID", defaultVisible: true, locked: true, mono: true, sortable: true },
  { key: "serialOrStart", label: "Serial#", engines: ["oracle"], defaultVisible: true, mono: true },
  { key: "instId", label: "Inst", engines: ["oracle"], defaultVisible: true, mono: true, requiresRac: true },
  { key: "username", label: "User", defaultVisible: true, sortable: true },
  { key: "database", label: "Database", defaultVisible: true, sortable: true },
  { key: "program", label: "Program / App", defaultVisible: true, truncate: true, sortable: true },
  { key: "clientHost", label: "Client Host", defaultVisible: true, mono: true, truncate: true, sortable: true },
  { key: "waitEvent", label: "Wait Event", defaultVisible: true, truncate: true, sortable: true },
  { key: "blockingBy", label: "Blocking By", defaultVisible: true, mono: true, sortable: true },
  { key: "used_ublk", label: "Undo Blks", engines: ["oracle"], defaultVisible: true, mono: true, requiresOracleTx: true },
  { key: "elapsedSeconds", label: "Elapsed", defaultVisible: true, mono: true, sortable: true },
  { key: "sqlPreview", label: "SQL Preview", defaultVisible: true, mono: true },

  // Extra Oracle columns
  { key: "osuser", label: "OS User", engines: ["oracle"], defaultVisible: false },
  { key: "sqlId", label: "SQL ID", engines: ["oracle"], defaultVisible: false, mono: true },
  { key: "conId", label: "CON_ID", engines: ["oracle"], defaultVisible: false, mono: true },
  { key: "waitType", label: "Wait Class", engines: ["oracle"], defaultVisible: false, truncate: true },
  { key: "wait_state", label: "Wait State", engines: ["oracle"], defaultVisible: false, mono: true },
  { key: "seconds_in_wait", label: "Wait Sec", engines: ["oracle"], defaultVisible: false, mono: true },
  { key: "used_urec", label: "Undo Recs", engines: ["oracle"], defaultVisible: false, mono: true, requiresOracleTx: true },
  { key: "logon_time", label: "Logon Time", engines: ["oracle"], defaultVisible: false, mono: true },

  // Extra PostgreSQL columns
  { key: "backend_type", label: "Backend Type", engines: ["postgres"], defaultVisible: false, truncate: true },
  { key: "waitType", label: "Wait Type", engines: ["postgres"], defaultVisible: false, truncate: true },
  { key: "serialOrStart", label: "Backend Start", engines: ["postgres"], defaultVisible: false, mono: true },
  { key: "xact_start", label: "Xact Start", engines: ["postgres"], defaultVisible: false, mono: true },
  { key: "state_change", label: "State Change", engines: ["postgres"], defaultVisible: false, mono: true },

  // Extra SQL Server columns
  { key: "cpu_time_ms", label: "CPU (ms)", engines: ["sqlserver"], defaultVisible: false, mono: true },
  { key: "logical_reads", label: "Logical Reads", engines: ["sqlserver"], defaultVisible: false, mono: true },
  { key: "open_tx_count", label: "Open Tx", engines: ["sqlserver"], defaultVisible: false, mono: true },
  { key: "wait_time_ms", label: "Wait Time (ms)", engines: ["sqlserver"], defaultVisible: false, mono: true },
  { key: "waitType", label: "Wait Type", engines: ["sqlserver"], defaultVisible: false, truncate: true },
  { key: "command", label: "Command", engines: ["sqlserver"], defaultVisible: false, mono: true },
  { key: "login_time", label: "Login Time", engines: ["sqlserver"], defaultVisible: false, mono: true },

  // Extra MySQL Family columns
  { key: "command", label: "Command", engines: ["mysql"], defaultVisible: true, mono: true },
  { key: "state", label: "State", engines: ["mysql"], defaultVisible: false, truncate: true },

  // Extra ClickHouse columns
  { key: "read_rows", label: "Read Rows", engines: ["clickhouse"], defaultVisible: true, mono: true },
  { key: "read_bytes", label: "Read Bytes", engines: ["clickhouse"], defaultVisible: true, mono: true },
  { key: "memory_usage", label: "Memory", engines: ["clickhouse"], defaultVisible: true, mono: true },
  { key: "is_initial_query", label: "Initial Query", engines: ["clickhouse"], defaultVisible: false, mono: true },
];

export function getAvailableColumns(
  engine: DbEngine | null,
  probe: ConnectionProbe | null,
): GridColumnDef[] {
  const effectiveEngine = engine ?? "postgres";
  return GRID_COLUMNS.filter((col) => {
    if (col.engines && !col.engines.includes(effectiveEngine)) return false;
    if (col.requiresRac && probe && (probe.oracleRac === false || !probe.oracleHasGvSession)) {
      return false;
    }
    if (col.requiresOracleTx && probe?.oracleHasTransaction === false) return false;
    return true;
  }).map((col) => {
    if (col.key === "id") {
      const label =
        effectiveEngine === "oracle"
          ? "SID"
          : effectiveEngine === "sqlserver"
            ? "SPID"
            : effectiveEngine === "mysql"
              ? "Conn ID"
              : effectiveEngine === "clickhouse"
                ? "Query ID"
                : "PID";
      return { ...col, label };
    }
    return col;
  });
}

export function getDefaultVisibleColumnKeys(
  engine: DbEngine | null,
  probe: ConnectionProbe | null,
): string[] {
  return getAvailableColumns(engine, probe)
    .filter((c) => c.defaultVisible || c.locked)
    .map((c) => c.key);
}

export function resolveVisibleColumnKeys(
  engine: DbEngine | null,
  probe: ConnectionProbe | null,
  savedKeys: readonly string[] | null | undefined,
): string[] {
  const available = getAvailableColumns(engine, probe);
  if (!savedKeys || !Array.isArray(savedKeys) || savedKeys.length === 0) {
    return available.filter((c) => c.defaultVisible || c.locked).map((c) => c.key);
  }
  const savedSet = new Set(savedKeys);
  return available
    .filter((c) => c.locked || savedSet.has(c.key))
    .map((c) => c.key);
}

export function resolveOrderedColumns(
  engine: DbEngine | null,
  probe: ConnectionProbe | null,
  savedOrder: readonly string[] | null | undefined,
): GridColumnDef[] {
  const available = getAvailableColumns(engine, probe);
  if (!savedOrder || !Array.isArray(savedOrder) || savedOrder.length === 0) {
    return available;
  }
  const byKey = new Map(available.map((c) => [c.key, c]));
  const result: GridColumnDef[] = [];
  const seen = new Set<string>();
  for (const key of savedOrder) {
    const col = byKey.get(key);
    if (col && !seen.has(key)) {
      result.push(col);
      seen.add(key);
    }
  }
  for (const col of available) {
    if (!seen.has(col.key)) {
      result.push(col);
    }
  }
  return result;
}

export function moveColumn(
  orderKeys: readonly string[],
  fromKey: string,
  toKey: string,
): string[] {
  if (!fromKey || !toKey || fromKey === toKey) return [...orderKeys];
  const fromIdx = orderKeys.indexOf(fromKey);
  const toIdx = orderKeys.indexOf(toKey);
  if (fromIdx === -1 || toIdx === -1) return [...orderKeys];
  const next = [...orderKeys];
  const [moved] = next.splice(fromIdx, 1);
  next.splice(toIdx, 0, moved!);
  return next;
}

export function nudgeColumn(
  orderKeys: readonly string[],
  key: string,
  delta: -1 | 1,
): string[] {
  const idx = orderKeys.indexOf(key);
  if (idx === -1) return [...orderKeys];
  const targetIdx = idx + delta;
  if (targetIdx < 0 || targetIdx >= orderKeys.length) return [...orderKeys];
  const next = [...orderKeys];
  const [moved] = next.splice(idx, 1);
  next.splice(targetIdx, 0, moved!);
  return next;
}

export function formatCellValue(row: SessionRow, key: string): string {
  switch (key) {
    case "id":
      return String(row.id);
    case "serialOrStart":
      return row.serialOrStart || "-";
    case "instId":
      return String(row.instId ?? 1);
    case "username":
      return row.username || "-";
    case "database":
      return row.database || "-";
    case "program":
      return row.program || "-";
    case "clientHost":
      return row.clientHost || "-";
    case "waitEvent":
      return row.waitEvent || row.waitType || "-";
    case "waitType":
      return row.waitType || "-";
    case "sqlId":
      return row.sqlId || "-";
    case "conId":
      return row.conId !== undefined && row.conId !== null ? String(row.conId) : "-";
    case "command":
      return row.command || "-";
    case "sqlPreview":
      return row.sqlPreview || "-";
    default: {
      const extra = row.extras[key];
      return extra !== undefined && extra !== null && extra !== "" ? String(extra) : "-";
    }
  }
}
