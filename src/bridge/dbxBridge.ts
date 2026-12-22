import type { DbEngine } from "../types/session";

export interface DbxConnectionSummary {
  id: string;
  name: string;
  dbType: string;
  dialect: string;
  databaseType?: string;
  connected: boolean;
  isConnected: boolean;
  readOnly: boolean;
  database?: string;
  schema?: string;
}

export interface DbxQueryColumn {
  name: string;
  dataType?: string;
}

export interface DbxQueryResult {
  dbType: string;
  columns: DbxQueryColumn[];
  rows: Record<string, unknown>[];
  truncated: boolean;
  elapsedMs: number;
}

export interface DbxRawQueryResult {
  dbType: string;
  columns: DbxQueryColumn[];
  rows: unknown[];
  truncated: boolean;
  elapsedMs: number;
}

export interface DbxPlanCapabilities {
  dbType: string;
  dbVersion?: string;
  supports: { estimatedPlan: boolean };
  limits: { maxTimeoutMs: number; maxPlanBytes: number };
}

export interface DbxPlanResult {
  dbType: string;
  dbVersion?: string;
  format: "json" | "xml" | "text" | string;
  rawPlan: unknown;
  truncated: boolean;
  warnings: string[];
}

export interface DbxWorkbenchContext {
  connectionId?: string;
  database?: string;
  schema?: string;
  id?: string;
  dbType?: string;
  name?: string;
  [key: string]: unknown;
}

export interface DbxPluginBridge {
  ready: Promise<DbxWorkbenchContext | undefined>;
  contributionId?: string;
  context?: DbxWorkbenchContext;
  locale: string;
  theme?: {
    appearance: "light" | "dark";
    tokens: Record<string, string>;
    editor?: { fontFamily: string; fontSize: number; theme: string };
  };
  capabilities?: Record<string, boolean>;
  getConnections(): Promise<DbxConnectionSummary[]>;
  queryData(req: {
    connectionId: string;
    database?: string;
    sql: string;
    maxRows?: number;
    timeoutMs?: number;
  }): Promise<DbxRawQueryResult>;
  getPlanCapabilities(connectionId: string): Promise<DbxPlanCapabilities>;
  explainPlan(req: {
    connectionId: string;
    database?: string;
    schema?: string;
    sql: string;
    mode: "estimated";
    timeoutMs?: number;
  }): Promise<DbxPlanResult>;
  invoke<T = unknown>(method: string, params?: unknown, options?: { timeoutMs?: number }): Promise<T>;
  copy(text: string): Promise<void>;
  storage: {
    get(key: string): Promise<unknown>;
    set(key: string, value: unknown): Promise<void>;
    delete(key: string): Promise<void>;
  };
  workbench?: {
    setTitle(title: string): Promise<void>;
  };
  onContext?(listener: (ctx: DbxWorkbenchContext) => void): () => void;
  onInit?(listener: (ctx: DbxWorkbenchContext) => void): () => void;
}

declare global {
  interface Window {
    dbxPlugin?: DbxPluginBridge;
  }
}

export function normalizeEngine(dbTypeRaw?: string): DbEngine | null {
  const value = (dbTypeRaw || "").toLowerCase().trim();
  if (value === "postgres" || value === "postgresql" || value === "pg") return "postgres";
  if (value === "oracle" || value === "oracledb") return "oracle";
  if (
    value === "sqlserver" ||
    value === "mssql" ||
    value === "sql_server" ||
    value === "sql server"
  ) {
    return "sqlserver";
  }
  if (
    value === "mysql" ||
    value === "mariadb" ||
    value === "tidb" ||
    value === "oceanbase" ||
    value === "doris" ||
    value === "starrocks"
  ) {
    return "mysql";
  }
  if (value === "clickhouse") return "clickhouse";
  return null;
}

/**
 * Concurrency queue capped at 2 in-flight `queryData` calls so we stay well
 * below DBX's hard ceiling of 4 concurrent bridge data queries.
 */
class QueryQueue {
  private active = 0;
  private readonly maxConcurrent = 2;
  private readonly waiting: Array<() => void> = [];

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= this.maxConcurrent) {
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
    this.active++;
    try {
      return await task();
    } finally {
      this.active--;
      const next = this.waiting.shift();
      if (next) next();
    }
  }
}

const queryQueue = new QueryQueue();

export function getBridge(): DbxPluginBridge | undefined {
  return window.dbxPlugin;
}

export function normalizeQueryRows(
  columns: DbxQueryColumn[],
  rawRows: unknown[],
): Record<string, unknown>[] {
  return rawRows.map((row) => {
    if (Array.isArray(row)) {
      const obj: Record<string, unknown> = {};
      for (let i = 0; i < columns.length; i++) {
        const colName = columns[i]?.name ?? `col_${i}`;
        if (!(colName in obj)) {
          obj[colName] = row[i];
        }
      }
      return obj;
    }
    if (row && typeof row === "object") {
      return row as Record<string, unknown>;
    }
    return {};
  });
}

export async function queuedQueryData(req: {
  connectionId: string;
  database?: string;
  sql: string;
  maxRows?: number;
  timeoutMs?: number;
}): Promise<DbxQueryResult> {
  const bridge = getBridge();
  if (!bridge) {
    throw new Error("DBX Plugin Bridge is not attached (open inside DBX Desktop).");
  }
  const raw = await queryQueue.run(() =>
    bridge.queryData({
      connectionId: req.connectionId,
      database: req.database,
      sql: req.sql,
      maxRows: req.maxRows ?? 1000,
      timeoutMs: req.timeoutMs ?? 15000,
    }),
  );
  return {
    ...raw,
    rows: normalizeQueryRows(raw.columns || [], raw.rows || []),
  };
}

export async function copyToClipboard(text: string): Promise<void> {
  const bridge = getBridge();
  if (bridge?.copy) {
    await bridge.copy(text);
    return;
  }
  await navigator.clipboard.writeText(text);
}
