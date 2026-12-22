export type DbEngine = "postgres" | "oracle" | "sqlserver" | "mysql" | "clickhouse";

export type PluginVariant = "universal" | "sidecar";

export type SessionStatusCategory =
  | "active"
  | "blocked"
  | "blocking"
  | "idle_in_tx"
  | "killed"
  | "idle"
  | "background";

export type QuickFilterPreset = "all" | "active" | "blocked" | "long_running";

export type DetailTabId = "sql" | "plan" | "locks" | "waits" | "info";

export interface SessionRow {
  /** Stable unique selection key across refreshes (e.g. "pg:12345" or "ora:1:123:456") */
  rowKey: string;
  engine: DbEngine;
  /** Primary identifier: PID/SID/SPID/ConnID (number) or ClickHouse query_id (string) */
  id: number | string;
  /** Secondary identifier for safe kill checks: Oracle SERIAL#, PG backend_start, SQL Server login_time */
  serialOrStart: string;
  /** Oracle RAC instance ID (undefined for PG/SQL Server or non-RAC) */
  instId?: number;
  /** Oracle CDB/PDB container ID */
  conId?: number;
  username: string;
  database: string;
  statusRaw: string;
  statusCategory: SessionStatusCategory;
  isBackground: boolean;
  isSelf: boolean;
  program: string;
  clientHost: string;
  waitType: string;
  waitEvent: string;
  blockingBy: string;
  blockingIds: number[];
  isBlocker: boolean;
  elapsedSeconds: number | null;
  command: string;
  sqlId?: string;
  sqlChildNumber?: number;
  sqlPreview: string;
  /** Engine-specific extra columns shown in optional columns & Session Info tab */
  extras: Record<string, string | number | boolean | null>;
}

export interface ConnectionProbe {
  selfId: number | string | null;
  selfInstId?: number | null;
  currentUser: string;
  currentDatabase: string;
  serverHost: string;
  serverPort: number | null;
  oracleServiceName?: string;
  oracleRac?: boolean;
  oracleSupportsConId?: boolean;
  oracleHasGvSession?: boolean;
  oracleHasTransaction?: boolean;
  oracleHasSqlView?: boolean;
  limitedPrivileges?: boolean;
  privilegeNotice?: string;
}

export interface PlanNode {
  id: string;
  parentId: string | null;
  depth: number;
  operation: string;
  options?: string;
  objectName?: string;
  cost?: number | null;
  rows?: number | null;
  bytes?: number | null;
  extra?: string;
}

export interface ExecutionPlanResult {
  kind: "runtime" | "estimated" | "unavailable";
  badgeLabel: string;
  summary?: string;
  nodes: PlanNode[];
  rawText: string;
  warnings: string[];
}

export interface LockItem {
  lockType: string;
  mode: string;
  requestMode: string;
  objectName: string;
  blocking: boolean;
  waiting: boolean;
  waitSeconds: number | null;
  holderId: string;
  extra: string;
}

export interface WaitStatItem {
  name: string;
  category: string;
  waitCount: number | null;
  timeMs: number | null;
  detail: string;
}

export interface KillActionOption {
  actionId: string;
  label: string;
  description: string;
  dangerLevel: "cancel" | "kill";
  sql: string;
}

export interface SidecarTargetConfig {
  connectionId: string;
  engine: DbEngine;
  host: string;
  port: number;
  database: string;
  username: string;
  sslMode?: "disable" | "prefer" | "require";
  oracleConnectMode?: "service" | "sid";
  clickhouseProtocol?: "http" | "https";
  encrypt?: boolean;
  trustServerCertificate?: boolean;
  updatedAt?: string;
}

export interface SidecarTestRequest {
  target: SidecarTargetConfig;
  password: string;
  useSavedPassword?: boolean;
}

export interface SidecarTestResponse {
  ok: boolean;
  elapsedMs: number;
  message: string;
}

export interface SidecarKillRequest {
  target: SidecarTargetConfig;
  password: string;
  rememberPassword: boolean;
  useSavedPassword?: boolean;
  actionId: string;
  sessionId: number | string;
  serialOrStart?: string;
  instId?: number;
}

export interface SidecarKillResponse {
  ok: boolean;
  message: string;
  sqlExecuted: string;
  statusOnlyOutput?: string;
}
