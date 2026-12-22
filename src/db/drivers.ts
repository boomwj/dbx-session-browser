import {
  getBridge,
  queuedQueryData,
  type DbxConnectionSummary,
} from "../bridge/dbxBridge";
import type {
  ConnectionProbe,
  DbEngine,
  ExecutionPlanResult,
  KillActionOption,
  LockItem,
  SessionRow,
  SessionStatusCategory,
  WaitStatItem,
} from "../types/session";
import {
  parseEstimatedPlan,
  parseOracleSqlPlanRows,
  parseSqlServerShowPlanXml,
  pickCol,
} from "./planParsers";
import {
  assertPositiveInt,
  escSqlLiteral,
  safeClickHouseQueryId,
} from "./validators";

const PG_BACKGROUND_TYPES = new Set([
  "autovacuum launcher",
  "autovacuum worker",
  "background writer",
  "checkpointer",
  "logical replication launcher",
  "stats collector",
  "walreceiver",
  "walsender",
  "walwriter",
  "io worker",
  "archiver",
]);

function str(v: unknown): string {
  if (v === null || v === undefined) return "";
  return String(v);
}

function num(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function parseIntList(v: unknown): number[] {
  if (Array.isArray(v)) {
    return v.map((x) => Number(x)).filter((n) => Number.isFinite(n) && n > 0);
  }
  if (typeof v === "string" && v.trim()) {
    return v
      .replace(/[{}[\]]/g, "")
      .split(",")
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n > 0);
  }
  return [];
}

function safeOracleToken(value: string, label: string): string {
  if (!/^[A-Za-z0-9_]+$/.test(value)) {
    throw new Error(`Invalid ${label}`);
  }
  return value;
}

// ============================================================================
// SQL Query Builders (kept strictly compliant with DBX sql_risk.rs gate:
//  - Single statement, no trailing semicolon
//  - No unquoted INTO in PG/SQL Server
//  - No unquoted DDL/DML keywords like create/update/alter/delete/drop/merge)
// ============================================================================

export function buildProbeSql(engine: DbEngine): string {
  if (engine === "postgres") {
    return [
      "SELECT",
      "  pg_backend_pid() AS self_id,",
      "  current_user AS current_user_name,",
      "  current_database() AS current_db,",
      "  COALESCE(inet_server_addr()::text, '') AS server_host,",
      "  inet_server_port() AS server_port",
    ].join("\n");
  }
  if (engine === "oracle") {
    return [
      "SELECT",
      "  TO_NUMBER(SYS_CONTEXT('USERENV', 'SID')) AS self_id,",
      "  TO_NUMBER(SYS_CONTEXT('USERENV', 'INSTANCE')) AS self_inst_id,",
      "  USER AS current_user_name,",
      "  SYS_CONTEXT('USERENV', 'DB_NAME') AS current_db,",
      "  SYS_CONTEXT('USERENV', 'SERVICE_NAME') AS service_name,",
      "  SYS_CONTEXT('USERENV', 'SERVER_HOST') AS server_host",
      "FROM DUAL",
    ].join("\n");
  }
  if (engine === "mysql") {
    return [
      "SELECT",
      "  CONNECTION_ID() AS self_id,",
      "  CURRENT_USER() AS current_user_name,",
      "  COALESCE(DATABASE(), '') AS current_db,",
      "  @@hostname AS server_host,",
      "  @@port AS server_port",
    ].join("\n");
  }
  if (engine === "clickhouse") {
    return [
      "SELECT",
      "  '' AS self_id,",
      "  currentUser() AS current_user_name,",
      "  currentDatabase() AS current_db,",
      "  hostName() AS server_host,",
      "  8123 AS server_port",
    ].join("\n");
  }
  return [
    "SELECT",
    "  @@SPID AS self_id,",
    "  SUSER_SNAME() AS current_user_name,",
    "  DB_NAME() AS current_db,",
    "  CAST(@@SERVERNAME AS NVARCHAR(256)) AS server_name,",
    "  CAST(CONNECTIONPROPERTY('local_net_address') AS VARCHAR(64)) AS server_host,",
    "  CAST(CONNECTIONPROPERTY('local_tcp_port') AS INT) AS server_port",
  ].join("\n");
}

export function buildSessionListSql(
  engine: DbEngine,
  maxRows: number,
  probe: ConnectionProbe,
): string {
  const limit = Math.min(Math.max(Math.trunc(maxRows), 1), 5000);
  if (engine === "postgres") {
    return [
      "SELECT",
      "  a.pid AS session_id,",
      "  COALESCE(to_char(a.backend_start, 'YYYY-MM-DD HH24:MI:SS'), '') AS backend_start_str,",
      "  COALESCE(a.usename, '') AS username,",
      "  COALESCE(a.datname, '') AS database_name,",
      "  COALESCE(a.state, '') AS state_raw,",
      "  COALESCE(a.backend_type, 'client backend') AS backend_type,",
      "  COALESCE(a.application_name, '') AS program,",
      "  COALESCE(COALESCE(a.client_hostname, a.client_addr::text), 'local') AS client_host,",
      "  COALESCE(a.wait_event_type, '') AS wait_type,",
      "  COALESCE(a.wait_event, '') AS wait_event,",
      "  pg_blocking_pids(a.pid) AS blocking_pids,",
      "  CASE WHEN a.query_start IS NOT NULL THEN EXTRACT(EPOCH FROM (clock_timestamp() - a.query_start)) ELSE NULL END AS elapsed_seconds,",
      "  COALESCE(to_char(a.xact_start, 'YYYY-MM-DD HH24:MI:SS'), '') AS xact_start_str,",
      "  COALESCE(to_char(a.state_change, 'YYYY-MM-DD HH24:MI:SS'), '') AS state_change_str,",
      "  COALESCE(LEFT(a.query, 2000), '') AS sql_preview",
      "FROM pg_stat_activity a",
      "ORDER BY",
      "  CASE WHEN cardinality(pg_blocking_pids(a.pid)) > 0 THEN 0 WHEN a.state = 'active' THEN 1 WHEN a.state LIKE 'idle in transaction%' THEN 2 ELSE 3 END,",
      "  a.query_start ASC NULLS LAST,",
      "  a.pid ASC",
      `LIMIT ${limit}`,
    ].join("\n");
  }

  if (engine === "oracle") {
    const useGv = probe.oracleHasGvSession !== false;
    const sessView = useGv ? "GV$SESSION" : "V$SESSION";
    const sqlView = useGv ? "GV$SQL" : "V$SQL";
    const txView = useGv ? "GV$TRANSACTION" : "V$TRANSACTION";
    const instSelect = useGv ? "s.INST_ID AS inst_id," : "1 AS inst_id,";
    const conSelect = probe.oracleSupportsConId ? "s.CON_ID AS con_id," : "NULL AS con_id,";
    const sqlJoinCond = useGv
      ? "q.INST_ID = s.INST_ID AND q.SQL_ID = s.SQL_ID AND q.CHILD_NUMBER = s.SQL_CHILD_NUMBER"
      : "q.SQL_ID = s.SQL_ID AND q.CHILD_NUMBER = s.SQL_CHILD_NUMBER";
    const txJoinCond = useGv
      ? "t.INST_ID = s.INST_ID AND t.SES_ADDR = s.SADDR"
      : "t.SES_ADDR = s.SADDR";
    const txSelect =
      probe.oracleHasTransaction !== false
        ? [
            `    (SELECT t.USED_UBLK FROM ${txView} t WHERE ${txJoinCond} AND ROWNUM = 1) AS used_ublk,`,
            `    (SELECT t.USED_UREC FROM ${txView} t WHERE ${txJoinCond} AND ROWNUM = 1) AS used_urec,`,
          ].join("\n")
        : "    NULL AS used_ublk,\n    NULL AS used_urec,";

    return [
      "SELECT * FROM (",
      "  SELECT",
      `    ${instSelect}`,
      "    s.SID AS session_id,",
      "    s.SERIAL# AS serial_num,",
      `    ${conSelect}`,
      "    NVL(s.USERNAME, s.TYPE) AS username,",
      "    NVL(s.SCHEMANAME, '') AS schema_name,",
      "    s.STATUS AS status_raw,",
      "    s.TYPE AS sess_type,",
      "    NVL(s.PROGRAM, '') AS program,",
      "    NVL(s.MACHINE, '') AS client_host,",
      "    NVL(s.OSUSER, '') AS osuser,",
      "    NVL(s.WAIT_CLASS, '') AS wait_type,",
      "    NVL(s.EVENT, '') AS wait_event,",
      "    s.STATE AS wait_state,",
      "    s.SECONDS_IN_WAIT AS seconds_in_wait,",
      "    s.BLOCKING_INSTANCE AS blocking_inst,",
      "    s.BLOCKING_SESSION AS blocking_sid,",
      "    s.LAST_CALL_ET AS elapsed_seconds,",
      "    NVL(s.COMMAND, 0) AS command_code,",
      "    NVL(s.SQL_ID, '') AS sql_id,",
      "    NVL(s.SQL_CHILD_NUMBER, 0) AS sql_child_number,",
      "    TO_CHAR(s.LOGON_TIME, 'YYYY-MM-DD HH24:MI:SS') AS logon_time_str,",
      txSelect,
      probe.oracleHasSqlView !== false
        ? `    (SELECT SUBSTR(q.SQL_TEXT, 1, 2000) FROM ${sqlView} q WHERE ${sqlJoinCond} AND ROWNUM = 1) AS sql_preview`
        : "    '' AS sql_preview",
      `  FROM ${sessView} s`,
      "  ORDER BY",
      "    CASE WHEN s.BLOCKING_SESSION IS NOT NULL THEN 0 WHEN s.STATUS = 'KILLED' THEN 1 WHEN s.STATUS = 'ACTIVE' AND s.TYPE = 'USER' THEN 2 WHEN s.TYPE = 'USER' THEN 3 ELSE 4 END,",
      "    s.LAST_CALL_ET DESC,",
      "    s.SID ASC",
      `) WHERE ROWNUM <= ${limit}`,
    ].join("\n");
  }

  if (engine === "mysql") {
    // SHOW FULL PROCESSLIST passes sql_risk.rs (Statement::ShowProcessList) and works across
    // MySQL, MariaDB, TiDB, OceanBase, Doris, and StarRocks even without PROCESS privilege.
    return "SHOW FULL PROCESSLIST";
  }

  if (engine === "clickhouse") {
    return [
      "SELECT",
      "  query_id,",
      "  user,",
      "  current_database,",
      "  address,",
      "  elapsed,",
      "  read_rows,",
      "  read_bytes,",
      "  memory_usage,",
      "  is_initial_query,",
      "  query",
      "FROM system.processes",
      "ORDER BY elapsed DESC",
      `LIMIT ${limit}`,
    ].join("\n");
  }

  // SQL Server
  const ownOnlyFilter = probe.limitedPrivileges ? "WHERE s.session_id = @@SPID" : "";
  return [
    `SELECT TOP (${limit})`,
    "  s.session_id AS session_id,",
    "  CONVERT(VARCHAR(23), s.login_time, 121) AS login_time_str,",
    "  COALESCE(s.login_name, '') AS username,",
    "  COALESCE(DB_NAME(r.database_id), DB_NAME(s.database_id), '') AS database_name,",
    "  COALESCE(r.status, s.status, '') AS status_raw,",
    "  s.is_user_process AS is_user_process,",
    "  COALESCE(s.program_name, '') AS program,",
    "  COALESCE(s.host_name, c.client_net_address, '') AS client_host,",
    "  COALESCE(r.wait_type, '') AS wait_type,",
    "  COALESCE(r.last_wait_type, '') AS wait_event,",
    "  COALESCE(r.wait_time, 0) AS wait_time_ms,",
    "  COALESCE(r.blocking_session_id, 0) AS blocking_sid,",
    "  CASE WHEN r.start_time IS NOT NULL THEN DATEDIFF(SECOND, r.start_time, GETDATE()) ELSE NULL END AS elapsed_seconds,",
    "  COALESCE(r.command, '') AS command_name,",
    "  COALESCE(s.cpu_time, 0) AS cpu_time_ms,",
    "  COALESCE(s.logical_reads, 0) AS logical_reads,",
    "  COALESCE(s.open_transaction_count, 0) AS open_tx_count,",
    "  COALESCE(LEFT(st.text, 2000), '') AS sql_preview",
    "FROM sys.dm_exec_sessions s",
    "LEFT JOIN sys.dm_exec_requests r ON s.session_id = r.session_id",
    "LEFT JOIN sys.dm_exec_connections c ON s.session_id = c.session_id",
    "OUTER APPLY sys.dm_exec_sql_text(COALESCE(r.sql_handle, c.most_recent_sql_handle)) st",
    ownOnlyFilter,
    "ORDER BY",
    "  CASE WHEN COALESCE(r.blocking_session_id, 0) > 0 THEN 0 WHEN r.session_id IS NOT NULL THEN 1 WHEN s.open_transaction_count > 0 THEN 2 ELSE 3 END,",
    "  r.start_time ASC,",
    "  s.session_id ASC",
  ]
    .filter(Boolean)
    .join("\n");
}

export function buildSingleSessionSqlQuery(session: SessionRow): string {
  if (session.engine === "clickhouse") {
    const qid = safeClickHouseQueryId(session.id);
    return `SELECT query AS full_sql FROM system.processes WHERE query_id = '${escSqlLiteral(qid)}' LIMIT 1`;
  }
  const id = assertPositiveInt(session.id, "session id");
  if (session.engine === "postgres") {
    return `SELECT query AS full_sql FROM pg_stat_activity WHERE pid = ${id}`;
  }
  if (session.engine === "mysql") {
    return `SELECT INFO AS full_sql FROM information_schema.PROCESSLIST WHERE ID = ${id}`;
  }
  if (session.engine === "oracle") {
    if (!session.sqlId) return "";
    const sqlId = safeOracleToken(session.sqlId, "SQL_ID");
    const child = Math.max(0, Math.trunc(session.sqlChildNumber ?? 0));
    const useGv = session.instId !== undefined;
    const view = useGv ? "GV$SQL" : "V$SQL";
    const instFilter = useGv ? `INST_ID = ${assertPositiveInt(session.instId!, "INST_ID")} AND ` : "";
    return `SELECT SQL_FULLTEXT AS full_sql FROM ${view} WHERE ${instFilter}SQL_ID = '${sqlId}' AND CHILD_NUMBER = ${child} AND ROWNUM = 1`;
  }
  return [
    "SELECT TOP (1)",
    "  COALESCE(st.text, '') AS full_sql",
    "FROM sys.dm_exec_sessions s",
    "LEFT JOIN sys.dm_exec_requests r ON s.session_id = r.session_id",
    "LEFT JOIN sys.dm_exec_connections c ON s.session_id = c.session_id",
    "OUTER APPLY sys.dm_exec_sql_text(COALESCE(r.sql_handle, c.most_recent_sql_handle)) st",
    `WHERE s.session_id = ${id}`,
  ].join("\n");
}

export function buildLocksSql(session: SessionRow, probe: ConnectionProbe): string {
  if (session.engine === "clickhouse") {
    return "";
  }
  const id = assertPositiveInt(session.id, "session id");
  if (session.engine === "postgres") {
    return [
      "SELECT",
      "  l.locktype AS lock_type,",
      "  l.mode AS lock_mode,",
      "  CASE WHEN l.granted THEN 'GRANTED' ELSE 'WAITING' END AS lock_state,",
      "  COALESCE(n.nspname || '.' || c.relname, l.relation::text, '') AS object_name,",
      "  COALESCE(array_to_string(pg_blocking_pids(l.pid), ', '), '') AS blocker_pids,",
      "  COALESCE(l.transactionid::text, l.virtualtransaction, '') AS tx_ref",
      "FROM pg_locks l",
      "LEFT JOIN pg_class c ON c.oid = l.relation",
      "LEFT JOIN pg_namespace n ON n.oid = c.relnamespace",
      `WHERE l.pid = ${id}`,
      "ORDER BY l.granted ASC, l.locktype ASC",
      "LIMIT 200",
    ].join("\n");
  }
  if (session.engine === "oracle") {
    const useGv = probe.oracleHasGvSession !== false;
    const view = useGv ? "GV$LOCK" : "V$LOCK";
    const instCol = useGv ? "l.INST_ID AS inst_id," : "1 AS inst_id,";
    const instWhere =
      useGv && session.instId ? ` AND l.INST_ID = ${assertPositiveInt(session.instId, "INST_ID")}` : "";
    return [
      "SELECT * FROM (",
      "  SELECT",
      `    ${instCol}`,
      "    l.SID AS sid,",
      "    l.TYPE AS lock_type,",
      "    DECODE(l.LMODE, 0,'None', 1,'Null', 2,'Row-S', 3,'Row-X', 4,'Share', 5,'S/Row-X', 6,'Exclusive', TO_CHAR(l.LMODE)) AS lock_mode,",
      "    DECODE(l.REQUEST, 0,'None', 1,'Null', 2,'Row-S', 3,'Row-X', 4,'Share', 5,'S/Row-X', 6,'Exclusive', TO_CHAR(l.REQUEST)) AS req_mode,",
      "    l.BLOCK AS is_blocking,",
      "    l.CTIME AS wait_seconds,",
      "    l.ID1 || ':' || l.ID2 AS lock_ids",
      `  FROM ${view} l`,
      `  WHERE l.SID = ${id}${instWhere}`,
      "  ORDER BY l.REQUEST DESC, l.BLOCK DESC, l.CTIME DESC",
      ") WHERE ROWNUM <= 200",
    ].join("\n");
  }
  if (session.engine === "mysql") {
    return [
      "SELECT",
      "  dl.LOCK_TYPE AS lock_type,",
      "  dl.LOCK_MODE AS lock_mode,",
      "  dl.LOCK_STATUS AS lock_status,",
      "  CONCAT(COALESCE(dl.OBJECT_SCHEMA, ''), '.', COALESCE(dl.OBJECT_NAME, '')) AS object_name,",
      "  COALESCE(dl.LOCK_DATA, '') AS lock_data",
      "FROM performance_schema.data_locks dl",
      "JOIN performance_schema.threads t ON t.THREAD_ID = dl.THREAD_ID",
      `WHERE t.PROCESSLIST_ID = ${id}`,
      "LIMIT 200",
    ].join("\n");
  }
  return [
    "SELECT TOP (200)",
    "  tl.resource_type AS lock_type,",
    "  tl.request_mode AS lock_mode,",
    "  tl.request_status AS req_status,",
    "  COALESCE(DB_NAME(tl.resource_database_id), '') + '.' + COALESCE(CAST(tl.resource_associated_entity_id AS VARCHAR(32)), '') AS object_name,",
    "  COALESCE(CAST(wt.blocking_session_id AS VARCHAR(16)), '') AS blocker_sid,",
    "  COALESCE(wt.wait_duration_ms, 0) AS wait_ms,",
    "  COALESCE(wt.wait_type, '') AS wait_type",
    "FROM sys.dm_tran_locks tl",
    "LEFT JOIN sys.dm_os_waiting_tasks wt ON tl.lock_owner_address = wt.resource_address",
    `WHERE tl.request_session_id = ${id}`,
    "ORDER BY CASE WHEN tl.request_status = 'WAIT' THEN 0 ELSE 1 END, tl.resource_type",
  ].join("\n");
}

export function buildWaitsSql(session: SessionRow, probe: ConnectionProbe): string {
  if (session.engine === "clickhouse") {
    return "";
  }
  const id = assertPositiveInt(session.id, "session id");
  if (session.engine === "postgres") {
    return [
      "SELECT",
      "  COALESCE(wait_event_type, 'CPU / None') AS wait_category,",
      "  COALESCE(wait_event, 'Running or Idle') AS wait_name,",
      "  state AS sess_state,",
      "  CASE WHEN query_start IS NOT NULL THEN ROUND(EXTRACT(EPOCH FROM (clock_timestamp() - query_start)) * 1000) ELSE 0 END AS elapsed_ms,",
      "  COALESCE(backend_type, '') AS detail",
      "FROM pg_stat_activity",
      `WHERE pid = ${id}`,
    ].join("\n");
  }
  if (session.engine === "oracle") {
    const useGv = probe.oracleHasGvSession !== false;
    const evView = useGv ? "GV$SESSION_EVENT" : "V$SESSION_EVENT";
    const instFilter =
      useGv && session.instId ? `AND INST_ID = ${assertPositiveInt(session.instId, "INST_ID")} ` : "";
    return [
      "SELECT * FROM (",
      "  SELECT",
      "    EVENT AS wait_name,",
      "    WAIT_CLASS AS wait_category,",
      "    TOTAL_WAITS AS total_waits,",
      "    ROUND(TIME_WAITED_MICRO / 1000, 2) AS time_ms,",
      "    ROUND(AVERAGE_WAIT * 10, 2) AS avg_ms",
      `  FROM ${evView}`,
      `  WHERE SID = ${id} ${instFilter}`,
      "  ORDER BY TIME_WAITED_MICRO DESC",
      ") WHERE ROWNUM <= 50",
    ].join("\n");
  }
  if (session.engine === "mysql") {
    return [
      "SELECT",
      "  ew.EVENT_NAME AS wait_name,",
      "  'Performance Schema Wait' AS wait_category,",
      "  1 AS total_waits,",
      "  ROUND(ew.TIMER_WAIT / 1000000000, 2) AS time_ms,",
      "  CONCAT(COALESCE(NULLIF(CONCAT(COALESCE(ew.OBJECT_SCHEMA, ''), '.', COALESCE(ew.OBJECT_NAME, '')), '.'), ''), IF(ew.OPERATION IS NOT NULL, CONCAT(' ', ew.OPERATION), '')) AS detail",
      "FROM performance_schema.events_waits_current ew",
      "JOIN performance_schema.threads t ON t.THREAD_ID = ew.THREAD_ID",
      `WHERE t.PROCESSLIST_ID = ${id}`,
      "ORDER BY ew.TIMER_WAIT DESC",
      "LIMIT 50",
    ].join("\n");
  }
  return [
    "SELECT TOP (50)",
    "  wait_type AS wait_name,",
    "  'Session Wait Stat' AS wait_category,",
    "  waiting_tasks_count AS total_waits,",
    "  wait_time_ms AS time_ms,",
    "  max_wait_time_ms AS max_ms",
    "FROM sys.dm_exec_session_wait_stats",
    `WHERE session_id = ${id}`,
    "ORDER BY wait_time_ms DESC",
  ].join("\n");
}

// ============================================================================
// High-Level Driver Operations
// ============================================================================

export async function probeConnection(
  connection: DbxConnectionSummary,
  engine: DbEngine,
): Promise<ConnectionProbe> {
  let res;
  try {
    res = await queuedQueryData({
      connectionId: connection.id,
      database: connection.database,
      sql: buildProbeSql(engine),
      maxRows: 10,
    });
  } catch (err) {
    if (engine === "mysql") {
      res = await queuedQueryData({
        connectionId: connection.id,
        database: connection.database,
        sql: [
          "SELECT",
          "  CONNECTION_ID() AS self_id,",
          "  CURRENT_USER() AS current_user_name,",
          "  COALESCE(DATABASE(), '') AS current_db",
        ].join("\n"),
        maxRows: 10,
      });
    } else {
      throw err;
    }
  }
  const row = res.rows[0] || {};
  const rawSelfId = pickCol(row, "self_id");
  const probe: ConnectionProbe = {
    selfId: engine === "clickhouse" ? str(rawSelfId) || null : num(rawSelfId),
    selfInstId: engine === "oracle" ? num(pickCol(row, "self_inst_id")) : undefined,
    currentUser: str(pickCol(row, "current_user_name")),
    currentDatabase: str(pickCol(row, "current_db")) || connection.database || "",
    serverHost: str(pickCol(row, "server_host")),
    serverPort: num(pickCol(row, "server_port")),
    oracleServiceName: str(pickCol(row, "service_name")) || undefined,
  };

  if (engine === "oracle") {
    try {
      const verRes = await queuedQueryData({
        connectionId: connection.id,
        database: connection.database,
        sql: "SELECT VERSION AS ver FROM PRODUCT_COMPONENT_VERSION WHERE ROWNUM = 1",
        maxRows: 1,
      });
      const verStr = str(pickCol(verRes.rows[0] || {}, "ver"));
      const major = parseInt(verStr.split(".")[0] || "12", 10);
      probe.oracleSupportsConId = Number.isFinite(major) ? major >= 12 : true;
    } catch {
      probe.oracleSupportsConId = true;
    }

    try {
      await queuedQueryData({
        connectionId: connection.id,
        database: connection.database,
        sql: "SELECT 1 AS ok FROM GV$SESSION WHERE ROWNUM = 1",
        maxRows: 1,
      });
      probe.oracleHasGvSession = true;
      try {
        const racRes = await queuedQueryData({
          connectionId: connection.id,
          database: connection.database,
          sql: "SELECT COUNT(DISTINCT INST_ID) AS cnt FROM GV$INSTANCE",
          maxRows: 1,
        });
        const instCount = num(pickCol(racRes.rows[0] || {}, "cnt")) ?? 1;
        probe.oracleRac = instCount > 1;
      } catch {
        probe.oracleRac = true;
      }
    } catch {
      probe.oracleHasGvSession = false;
      probe.oracleRac = false;
      try {
        await queuedQueryData({
          connectionId: connection.id,
          database: connection.database,
          sql: "SELECT 1 AS ok FROM V$SESSION WHERE ROWNUM = 1",
          maxRows: 1,
        });
      } catch (err) {
        probe.limitedPrivileges = true;
        probe.privilegeNotice =
          err instanceof Error
            ? `Missing Oracle V$SESSION/GV$SESSION privilege (${err.message}). Ask DBA for SELECT_CATALOG_ROLE or GRANT SELECT ON V_$SESSION.`
            : "Missing Oracle V$SESSION/GV$SESSION privilege.";
      }
    }
  }

  return probe;
}

export async function fetchSessions(
  connection: DbxConnectionSummary,
  engine: DbEngine,
  maxRows: number,
  probe: ConnectionProbe,
): Promise<{ rows: SessionRow[]; truncated: boolean; elapsedMs: number; probe: ConnectionProbe }> {
  let effectiveProbe = probe;
  let result;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      result = await queuedQueryData({
        connectionId: connection.id,
        database: connection.database,
        sql: buildSessionListSql(engine, maxRows, effectiveProbe),
        maxRows,
      });
      break;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // SQL Server fallback without VIEW SERVER STATE
      if (engine === "sqlserver" && !effectiveProbe.limitedPrivileges && /VIEW SERVER STATE|permission/i.test(msg)) {
        effectiveProbe = {
          ...effectiveProbe,
          limitedPrivileges: true,
          privilegeNotice: "VIEW SERVER STATE permission is missing — showing only your own SQL Server session (@@SPID).",
        };
        continue;
      }
      if (engine === "oracle" && effectiveProbe.oracleSupportsConId && /CON_ID|ORA-00904/i.test(msg)) {
        effectiveProbe = { ...effectiveProbe, oracleSupportsConId: false };
        continue;
      }
      if (engine === "oracle" && effectiveProbe.oracleHasTransaction !== false && /TRANSACTION|ORA-00942/i.test(msg)) {
        effectiveProbe = { ...effectiveProbe, oracleHasTransaction: false };
        continue;
      }
      if (engine === "oracle" && effectiveProbe.oracleHasSqlView !== false && /SQL_TEXT|V\$SQL|GV\$SQL|ORA-00942/i.test(msg)) {
        effectiveProbe = { ...effectiveProbe, oracleHasSqlView: false };
        continue;
      }
      throw err;
    }
  }
  if (!result) {
    throw new Error("Failed to fetch sessions after privilege fallbacks.");
  }

  const rawRows = result.rows;
  const blockerKeySet = new Set<string>();
  const parsed: SessionRow[] = rawRows.map((r): SessionRow => {
    if (engine === "postgres") {
      const id = num(pickCol(r, "session_id")) ?? 0;
      const blockingIds = parseIntList(pickCol(r, "blocking_pids"));
      blockingIds.forEach((b) => blockerKeySet.add(String(b)));
      const stateRaw = str(pickCol(r, "state_raw"));
      const backendType = str(pickCol(r, "backend_type"));
      const isBg = PG_BACKGROUND_TYPES.has(backendType.toLowerCase()) || !str(pickCol(r, "username"));
      const statusCategory = classifyPgStatus(stateRaw, blockingIds.length > 0, isBg);
      const startStr = str(pickCol(r, "backend_start_str"));
      return {
        rowKey: `pg:${id}:${startStr}`,
        engine,
        id,
        serialOrStart: startStr,
        username: str(pickCol(r, "username")) || backendType,
        database: str(pickCol(r, "database_name")),
        statusRaw: stateRaw || backendType,
        statusCategory,
        isBackground: isBg,
        isSelf: effectiveProbe.selfId === id,
        program: str(pickCol(r, "program")),
        clientHost: str(pickCol(r, "client_host")),
        waitType: str(pickCol(r, "wait_type")),
        waitEvent: str(pickCol(r, "wait_event")),
        blockingBy: blockingIds.join(", "),
        blockingIds,
        isBlocker: false,
        elapsedSeconds: num(pickCol(r, "elapsed_seconds")),
        command: backendType,
        sqlPreview: str(pickCol(r, "sql_preview")),
        extras: {
          backend_type: backendType,
          xact_start: str(pickCol(r, "xact_start_str")),
          state_change: str(pickCol(r, "state_change_str")),
        },
      };
    }

    if (engine === "oracle") {
      const instId = num(pickCol(r, "inst_id")) ?? 1;
      const id = num(pickCol(r, "session_id")) ?? 0;
      const serial = str(pickCol(r, "serial_num"));
      const blockingSid = num(pickCol(r, "blocking_sid"));
      const blockingInst = num(pickCol(r, "blocking_inst"));
      if (blockingSid && blockingSid > 0) {
        const blkKey = effectiveProbe.oracleHasGvSession
          ? `${blockingInst && blockingInst > 0 ? blockingInst : instId}:${blockingSid}`
          : String(blockingSid);
        blockerKeySet.add(blkKey);
      }
      const sessType = str(pickCol(r, "sess_type"));
      const statusRaw = str(pickCol(r, "status_raw"));
      const upperStatus = statusRaw.toUpperCase();
      const isBg = sessType.toUpperCase() === "BACKGROUND";
      const isBlocked = Boolean(blockingSid && blockingSid > 0);
      let statusCategory: SessionStatusCategory = "idle";
      if (upperStatus === "KILLED" || upperStatus === "SNIPED") statusCategory = "killed";
      else if (isBlocked) statusCategory = "blocked";
      else if (isBg) statusCategory = "background";
      else if (upperStatus === "ACTIVE") statusCategory = "active";

      const usedUblk = num(pickCol(r, "used_ublk"));
      const usedUrec = num(pickCol(r, "used_urec"));

      return {
        rowKey: `ora:${instId}:${id}:${serial}`,
        engine,
        id,
        serialOrStart: serial,
        instId: effectiveProbe.oracleHasGvSession ? instId : undefined,
        conId: num(pickCol(r, "con_id")) ?? undefined,
        username: str(pickCol(r, "username")),
        database: str(pickCol(r, "schema_name")),
        statusRaw,
        statusCategory,
        isBackground: isBg,
        isSelf: effectiveProbe.selfId === id,
        program: str(pickCol(r, "program")),
        clientHost: str(pickCol(r, "client_host")),
        waitType: str(pickCol(r, "wait_type")),
        waitEvent: str(pickCol(r, "wait_event")),
        blockingBy: blockingSid ? (blockingInst ? `${blockingSid} (@${blockingInst})` : String(blockingSid)) : "",
        blockingIds: blockingSid ? [blockingSid] : [],
        isBlocker: false,
        elapsedSeconds: num(pickCol(r, "elapsed_seconds")),
        command: str(pickCol(r, "command_code")),
        sqlId: str(pickCol(r, "sql_id")) || undefined,
        sqlChildNumber: num(pickCol(r, "sql_child_number")) ?? 0,
        sqlPreview: str(pickCol(r, "sql_preview")),
        extras: {
          serial,
          inst_id: effectiveProbe.oracleHasGvSession ? instId : 1,
          con_id: num(pickCol(r, "con_id")),
          osuser: str(pickCol(r, "osuser")),
          logon_time: str(pickCol(r, "logon_time_str")),
          wait_state: str(pickCol(r, "wait_state")),
          seconds_in_wait: num(pickCol(r, "seconds_in_wait")),
          used_ublk: usedUblk,
          used_urec: usedUrec,
        },
      };
    }

    if (engine === "mysql") {
      const id = num(pickCol(r, "Id")) ?? 0;
      const username = str(pickCol(r, "User"));
      const clientHost = str(pickCol(r, "Host"));
      const database = str(pickCol(r, "db"));
      const command = str(pickCol(r, "Command"));
      const elapsedSeconds = num(pickCol(r, "Time"));
      const stateRaw = str(pickCol(r, "State"));
      const fullInfo = str(pickCol(r, "Info"));
      const cmdLower = command.toLowerCase();
      const stateLower = stateRaw.toLowerCase();
      const isBg =
        cmdLower === "daemon" ||
        username.toLowerCase() === "system user" ||
        username.toLowerCase() === "event_scheduler";
      let statusCategory: SessionStatusCategory = "idle";
      if (cmdLower === "killed") statusCategory = "killed";
      else if (isBg) statusCategory = "background";
      else if (
        stateLower.includes("waiting for") ||
        stateLower.includes("table lock") ||
        stateLower.includes("metadata lock")
      ) {
        statusCategory = "blocked";
      } else if (cmdLower === "sleep") statusCategory = "idle";
      else if (fullInfo || cmdLower !== "") statusCategory = "active";

      return {
        rowKey: `mysql:${id}`,
        engine,
        id,
        serialOrStart: "",
        username,
        database,
        statusRaw: stateRaw || command,
        statusCategory,
        isBackground: isBg,
        isSelf: effectiveProbe.selfId === id,
        program: "",
        clientHost,
        waitType: command,
        waitEvent: stateRaw,
        blockingBy: "",
        blockingIds: [],
        isBlocker: false,
        elapsedSeconds,
        command,
        sqlPreview: fullInfo.slice(0, 2000),
        extras: {
          command,
          state: stateRaw,
          full_info: fullInfo,
        },
      };
    }

    if (engine === "clickhouse") {
      const queryId = str(pickCol(r, "query_id"));
      const username = str(pickCol(r, "user"));
      const database = str(pickCol(r, "current_database"));
      const clientHost = str(pickCol(r, "address"));
      const elapsedSeconds = num(pickCol(r, "elapsed"));
      const readRows = num(pickCol(r, "read_rows"));
      const readBytes = num(pickCol(r, "read_bytes"));
      const memoryUsage = num(pickCol(r, "memory_usage"));
      const rawInit = pickCol(r, "is_initial_query");
      const isInitialQuery = rawInit === true || num(rawInit) === 1;
      const fullQuery = str(pickCol(r, "query"));
      const command = isInitialQuery ? "INITIAL" : "SUBQUERY";
      const isMonitoringQuery =
        fullQuery.includes("FROM system.processes") &&
        fullQuery.includes("is_initial_query") &&
        fullQuery.includes("memory_usage");

      return {
        rowKey: `ch:${queryId}`,
        engine,
        id: queryId,
        serialOrStart: "",
        username,
        database,
        statusRaw: "running",
        statusCategory: "active",
        isBackground: false,
        isSelf:
          isMonitoringQuery ||
          (effectiveProbe.selfId !== null && String(effectiveProbe.selfId) === queryId),
        program: "",
        clientHost,
        waitType: command,
        waitEvent: "",
        blockingBy: "",
        blockingIds: [],
        isBlocker: false,
        elapsedSeconds,
        command,
        sqlPreview: fullQuery.slice(0, 2000),
        extras: {
          query_id: queryId,
          read_rows: readRows,
          read_bytes: readBytes,
          memory_usage: memoryUsage,
          is_initial_query: isInitialQuery,
          full_info: fullQuery,
        },
      };
    }

    // SQL Server
    const id = num(pickCol(r, "session_id")) ?? 0;
    const blockingSid = num(pickCol(r, "blocking_sid")) ?? 0;
    if (blockingSid > 0) blockerKeySet.add(String(blockingSid));
    const isUser = Boolean(pickCol(r, "is_user_process"));
    const isBg = !isUser || id <= 50;
    const statusRaw = str(pickCol(r, "status_raw"));
    const openTx = num(pickCol(r, "open_tx_count")) ?? 0;
    let statusCategory: SessionStatusCategory = "idle";
    if (blockingSid > 0) statusCategory = "blocked";
    else if (isBg) statusCategory = "background";
    else if (["running", "runnable", "suspended"].includes(statusRaw.toLowerCase())) statusCategory = "active";
    else if (openTx > 0) statusCategory = "idle_in_tx";

    const loginTime = str(pickCol(r, "login_time_str"));
    return {
      rowKey: `mssql:${id}:${loginTime}`,
      engine,
      id,
      serialOrStart: loginTime,
      username: str(pickCol(r, "username")),
      database: str(pickCol(r, "database_name")),
      statusRaw,
      statusCategory,
      isBackground: isBg,
      isSelf: effectiveProbe.selfId === id,
      program: str(pickCol(r, "program")),
      clientHost: str(pickCol(r, "client_host")),
      waitType: str(pickCol(r, "wait_type")),
      waitEvent: str(pickCol(r, "wait_event")),
      blockingBy: blockingSid > 0 ? String(blockingSid) : "",
      blockingIds: blockingSid > 0 ? [blockingSid] : [],
      isBlocker: false,
      elapsedSeconds: num(pickCol(r, "elapsed_seconds")),
      command: str(pickCol(r, "command_name")),
      sqlPreview: str(pickCol(r, "sql_preview")),
      extras: {
        cpu_time_ms: num(pickCol(r, "cpu_time_ms")),
        logical_reads: num(pickCol(r, "logical_reads")),
        open_tx_count: openTx,
        wait_time_ms: num(pickCol(r, "wait_time_ms")),
        login_time: loginTime,
      },
    };
  });

  // Mark blockers that aren't already waiting themselves
  for (const row of parsed) {
    const key =
      row.engine === "oracle" && effectiveProbe.oracleHasGvSession
        ? `${row.instId ?? 1}:${row.id}`
        : String(row.id);
    if (blockerKeySet.has(key)) {
      row.isBlocker = true;
      if (row.statusCategory !== "blocked") {
        row.statusCategory = "blocking";
      }
    }
  }

  return { rows: parsed, truncated: result.truncated, elapsedMs: result.elapsedMs, probe: effectiveProbe };
}

function classifyPgStatus(
  stateRaw: string,
  isBlocked: boolean,
  isBg: boolean,
): SessionStatusCategory {
  if (isBlocked) return "blocked";
  if (isBg) return "background";
  const lower = stateRaw.toLowerCase();
  if (lower === "active") return "active";
  if (lower.startsWith("idle in transaction")) return "idle_in_tx";
  return "idle";
}

export async function fetchSessionFullSql(
  connection: DbxConnectionSummary,
  session: SessionRow,
): Promise<string> {
  if (
    (session.engine === "mysql" || session.engine === "clickhouse") &&
    typeof session.extras.full_info === "string"
  ) {
    return session.extras.full_info;
  }
  const sql = buildSingleSessionSqlQuery(session);
  if (!sql) return session.sqlPreview || "";
  const res = await queuedQueryData({
    connectionId: connection.id,
    database: connection.database,
    sql,
    maxRows: 1,
  });
  return str(pickCol(res.rows[0] || {}, "full_sql")) || session.sqlPreview || "";
}

export async function fetchExecutionPlan(
  connection: DbxConnectionSummary,
  session: SessionRow,
  fullSql: string,
  probe: ConnectionProbe,
): Promise<ExecutionPlanResult> {
  if (session.engine === "oracle") {
    if (!session.sqlId) {
      return {
        kind: "unavailable",
        badgeLabel: "No Active SQL_ID",
        nodes: [],
        rawText: "This Oracle session has no SQL_ID currently attached.",
        warnings: [],
      };
    }
    const sqlId = safeOracleToken(session.sqlId, "SQL_ID");
    const child = Math.max(0, Math.trunc(session.sqlChildNumber ?? 0));
    const useGv = probe.oracleHasGvSession !== false;
    const view = useGv ? "GV$SQL_PLAN" : "V$SQL_PLAN";
    const instFilter =
      useGv && session.instId ? `INST_ID = ${assertPositiveInt(session.instId, "INST_ID")} AND ` : "";
    const sql = [
      "SELECT",
      "  ID, PARENT_ID, DEPTH, OPERATION, OPTIONS, OBJECT_OWNER, OBJECT_NAME,",
      "  COST, CARDINALITY, BYTES, ACCESS_PREDICATES, FILTER_PREDICATES",
      `FROM ${view}`,
      `WHERE ${instFilter}SQL_ID = '${sqlId}' AND CHILD_NUMBER = ${child}`,
      "ORDER BY ID ASC",
    ].join("\n");
    const res = await queuedQueryData({
      connectionId: connection.id,
      database: connection.database,
      sql,
      maxRows: 1000,
    });
    return parseOracleSqlPlanRows(res.rows);
  }

  if (session.engine === "sqlserver") {
    const id = assertPositiveInt(session.id, "SPID");
    const sql = [
      "SELECT TOP (1)",
      "  CAST(qp.query_plan AS NVARCHAR(MAX)) AS plan_xml",
      "FROM sys.dm_exec_requests r",
      "CROSS APPLY sys.dm_exec_query_plan(r.plan_handle) qp",
      `WHERE r.session_id = ${id}`,
    ].join("\n");
    const res = await queuedQueryData({
      connectionId: connection.id,
      database: connection.database,
      sql,
      maxRows: 1,
    });
    const xml = str(pickCol(res.rows[0] || {}, "plan_xml"));
    return parseSqlServerShowPlanXml(xml);
  }

  if (session.engine === "clickhouse") {
    return {
      kind: "unavailable",
      badgeLabel: "Unavailable for ClickHouse",
      nodes: [],
      rawText: "Execution plan inspection is not supported for active ClickHouse queries in Session Browser.",
      warnings: [],
    };
  }

  // PostgreSQL & MySQL: host.plans:read (Estimated EXPLAIN)
  const bridge = getBridge();
  if (!bridge) throw new Error("DBX Plugin Bridge unavailable");

  const trimmed = fullSql.trim();
  if (!trimmed || trimmed === "<insufficient privilege>") {
    return {
      kind: "unavailable",
      badgeLabel: "Estimated Plan Unavailable",
      nodes: [],
      rawText: "No readable SQL statement available for EXPLAIN.",
      warnings: [],
    };
  }
  if (!/^(select|with|values)\b/i.test(trimmed)) {
    return {
      kind: "unavailable",
      badgeLabel: "Estimated Plan Skipped",
      nodes: [],
      rawText:
        session.engine === "mysql"
          ? "DBX host.plans:read only explains read-only SELECT / WITH / VALUES statements for MySQL."
          : "DBX host.plans:read only explains read-only SELECT / WITH / VALUES statements for PostgreSQL.",
      warnings: [],
    };
  }
  if (session.engine === "postgres" && /\$[0-9]+/.test(trimmed)) {
    return {
      kind: "unavailable",
      badgeLabel: "Parameterized SQL ($1, $2...)",
      nodes: [],
      rawText:
        "PostgreSQL EXPLAIN via host.plans:read cannot run directly on prepared/parameterized SQL containing $1, $2 placeholders.",
      warnings: [],
    };
  }

  const caps = await bridge.getPlanCapabilities(connection.id);
  if (!caps.supports.estimatedPlan) {
    return {
      kind: "unavailable",
      badgeLabel: "Unsupported by Host",
      nodes: [],
      rawText: "DBX host reports estimatedPlan is unsupported for this connection.",
      warnings: [],
    };
  }

  const plan = await bridge.explainPlan({
    connectionId: connection.id,
    database: session.database || connection.database,
    sql: trimmed,
    mode: "estimated",
    timeoutMs: Math.min(15000, caps.limits.maxTimeoutMs || 15000),
  });
  return parseEstimatedPlan(plan.rawPlan, plan.format, plan.warnings);
}

export async function fetchSessionLocks(
  connection: DbxConnectionSummary,
  session: SessionRow,
  probe: ConnectionProbe,
): Promise<LockItem[]> {
  if (session.engine === "clickhouse") {
    return [];
  }
  let res;
  try {
    res = await queuedQueryData({
      connectionId: connection.id,
      database: connection.database,
      sql: buildLocksSql(session, probe),
      maxRows: 200,
    });
  } catch (err) {
    if (session.engine === "mysql") {
      return [];
    }
    throw err;
  }

  return res.rows.map((r) => {
    if (session.engine === "postgres") {
      const state = str(pickCol(r, "lock_state"));
      const blockers = str(pickCol(r, "blocker_pids"));
      return {
        lockType: str(pickCol(r, "lock_type")),
        mode: str(pickCol(r, "lock_mode")),
        requestMode: state,
        objectName: str(pickCol(r, "object_name")),
        blocking: false,
        waiting: state === "WAITING",
        waitSeconds: null,
        holderId: blockers,
        extra: str(pickCol(r, "tx_ref")),
      };
    }
    if (session.engine === "oracle") {
      const req = str(pickCol(r, "req_mode"));
      const blk = num(pickCol(r, "is_blocking")) ?? 0;
      return {
        lockType: str(pickCol(r, "lock_type")),
        mode: str(pickCol(r, "lock_mode")),
        requestMode: req,
        objectName: str(pickCol(r, "lock_ids")),
        blocking: blk > 0,
        waiting: req !== "None",
        waitSeconds: num(pickCol(r, "wait_seconds")),
        holderId: `SID ${pickCol(r, "sid")} (@${pickCol(r, "inst_id")})`,
        extra: "",
      };
    }
    if (session.engine === "mysql") {
      const lockStatus = str(pickCol(r, "lock_status"));
      return {
        lockType: str(pickCol(r, "lock_type")),
        mode: str(pickCol(r, "lock_mode")),
        requestMode: lockStatus,
        objectName: str(pickCol(r, "object_name")),
        blocking: false,
        waiting: lockStatus.toUpperCase() === "WAITING",
        waitSeconds: null,
        holderId: "",
        extra: str(pickCol(r, "lock_data")),
      };
    }
    const status = str(pickCol(r, "req_status"));
    return {
      lockType: str(pickCol(r, "lock_type")),
      mode: str(pickCol(r, "lock_mode")),
      requestMode: status,
      objectName: str(pickCol(r, "object_name")),
      blocking: false,
      waiting: status === "WAIT",
      waitSeconds: (num(pickCol(r, "wait_ms")) ?? 0) / 1000,
      holderId: str(pickCol(r, "blocker_sid")),
      extra: str(pickCol(r, "wait_type")),
    };
  });
}

export async function fetchSessionWaits(
  connection: DbxConnectionSummary,
  session: SessionRow,
  probe: ConnectionProbe,
): Promise<WaitStatItem[]> {
  if (session.engine === "clickhouse") {
    return [
      {
        name: "Read Rows",
        category: "ClickHouse Query Metric",
        waitCount: num(session.extras.read_rows),
        timeMs: null,
        detail: "Rows read so far by this query",
      },
      {
        name: "Read Bytes",
        category: "ClickHouse Query Metric",
        waitCount: num(session.extras.read_bytes),
        timeMs: null,
        detail: "Bytes read so far by this query",
      },
      {
        name: "Memory Usage (bytes)",
        category: "ClickHouse Query Metric",
        waitCount: num(session.extras.memory_usage),
        timeMs: null,
        detail: "Current memory usage in bytes",
      },
      {
        name: "Elapsed",
        category: "ClickHouse Query Metric",
        waitCount: null,
        timeMs: session.elapsedSeconds !== null ? Math.round(session.elapsedSeconds * 1000) : null,
        detail: session.extras.is_initial_query ? "Initial query" : "Subquery",
      },
    ];
  }

  const txItems: WaitStatItem[] = [];
  if (session.engine === "oracle" && probe.oracleHasTransaction !== false) {
    try {
      const id = assertPositiveInt(session.id, "SID");
      const useGv = probe.oracleHasGvSession !== false;
      const sessView = useGv ? "GV$SESSION" : "V$SESSION";
      const txView = useGv ? "GV$TRANSACTION" : "V$TRANSACTION";
      const joinCond = useGv
        ? "t.INST_ID = s.INST_ID AND t.SES_ADDR = s.SADDR"
        : "t.SES_ADDR = s.SADDR";
      const instFilter =
        useGv && session.instId ? ` AND s.INST_ID = ${assertPositiveInt(session.instId, "INST_ID")}` : "";
      const txSql = [
        "SELECT",
        "  t.USED_UBLK AS used_ublk,",
        "  t.USED_UREC AS used_urec,",
        "  t.START_TIME AS start_time,",
        "  t.STATUS AS tx_status,",
        "  s.STATUS AS sess_status",
        `FROM ${sessView} s`,
        `JOIN ${txView} t ON ${joinCond}`,
        `WHERE s.SID = ${id}${instFilter} AND ROWNUM = 1`,
      ].join("\n");
      const txRes = await queuedQueryData({
        connectionId: connection.id,
        database: connection.database,
        sql: txSql,
        maxRows: 1,
      });
      const r = txRes.rows[0];
      if (r) {
        const ublk = num(pickCol(r, "used_ublk"));
        const urec = num(pickCol(r, "used_urec"));
        const txStatus = str(pickCol(r, "tx_status"));
        const startTime = str(pickCol(r, "start_time"));
        const sessStatus = str(pickCol(r, "sess_status")).toUpperCase();
        const rollingBack = sessStatus === "KILLED" || sessStatus === "SNIPED";
        txItems.push({
          name: rollingBack ? "Rollback Progress (Undo)" : "Active Transaction (Undo)",
          category: "Transaction / Undo",
          waitCount: urec,
          timeMs: null,
          detail: `USED_UBLK=${ublk ?? 0} blocks, USED_UREC=${urec ?? 0} records, status=${txStatus || "-"}, started=${startTime || "-"}`,
        });
      }
    } catch {
      // Ignore if user lacks V$TRANSACTION / GV$TRANSACTION access
    }
  }

  try {
    const res = await queuedQueryData({
      connectionId: connection.id,
      database: connection.database,
      sql: buildWaitsSql(session, probe),
      maxRows: 50,
    });
    return [
      ...txItems,
      ...res.rows.map((r) => ({
        name: str(pickCol(r, "wait_name")),
        category: str(pickCol(r, "wait_category")),
        waitCount: num(pickCol(r, "total_waits")),
        timeMs: num(pickCol(r, "time_ms")) ?? num(pickCol(r, "elapsed_ms")),
        detail: str(pickCol(r, "detail") ?? pickCol(r, "sess_state") ?? pickCol(r, "avg_ms") ?? pickCol(r, "max_ms")),
      })),
    ];
  } catch (err) {
    if (session.engine === "mysql") {
      return [];
    }
    // SQL Server < 2016 fallback (no sys.dm_exec_session_wait_stats)
    if (session.engine === "sqlserver") {
      const id = assertPositiveInt(session.id, "SPID");
      const fallback = await queuedQueryData({
        connectionId: connection.id,
        database: connection.database,
        sql: [
          "SELECT TOP (20)",
          "  wait_type AS wait_name,",
          "  'Waiting Task' AS wait_category,",
          "  1 AS total_waits,",
          "  wait_duration_ms AS time_ms,",
          "  COALESCE(resource_description, '') AS detail",
          "FROM sys.dm_os_waiting_tasks",
          `WHERE session_id = ${id}`,
        ].join("\n"),
        maxRows: 20,
      });
      return fallback.rows.map((r) => ({
        name: str(pickCol(r, "wait_name")),
        category: str(pickCol(r, "wait_category")),
        waitCount: num(pickCol(r, "total_waits")),
        timeMs: num(pickCol(r, "time_ms")),
        detail: str(pickCol(r, "detail")),
      }));
    }
    throw err;
  }
}

export function getKillOptionsForSession(session: SessionRow): KillActionOption[] {
  if (session.engine === "clickhouse") {
    const qid = safeClickHouseQueryId(session.id);
    const escaped = escSqlLiteral(qid);
    return [
      {
        actionId: "ch_kill_sync",
        label: "Kill Query (SYNC)",
        description: "Cancels the ClickHouse query and waits until it stops.",
        dangerLevel: "kill",
        sql: `KILL QUERY WHERE query_id = '${escaped}' SYNC;`,
      },
      {
        actionId: "ch_kill_async",
        label: "Kill Query (ASYNC)",
        description: "Requests ClickHouse to cancel the query asynchronously.",
        dangerLevel: "cancel",
        sql: `KILL QUERY WHERE query_id = '${escaped}';`,
      },
    ];
  }

  const id = assertPositiveInt(session.id, "session id");
  if (session.engine === "mysql") {
    return [
      {
        actionId: "mysql_kill_query",
        label: "Kill Query (KILL QUERY)",
        description: "Terminates only the currently running statement; keeps the connection open.",
        dangerLevel: "cancel",
        sql: `KILL QUERY ${id};`,
      },
      {
        actionId: "mysql_kill",
        label: "Kill Connection (KILL)",
        description: "Terminates the MySQL connection and rolls back any open transaction.",
        dangerLevel: "kill",
        sql: `KILL ${id};`,
      },
    ];
  }

  if (session.engine === "postgres") {
    return [
      {
        actionId: "pg_cancel",
        label: "Cancel Current Query",
        description: "Sends SIGINT via pg_cancel_backend() — stops only the running statement.",
        dangerLevel: "cancel",
        sql: `SELECT pg_cancel_backend(${id});`,
      },
      {
        actionId: "pg_terminate",
        label: "Terminate Session",
        description: "Terminates the backend connection via pg_terminate_backend().",
        dangerLevel: "kill",
        sql: `SELECT pg_terminate_backend(${id});`,
      },
    ];
  }

  if (session.engine === "oracle") {
    const serialNum = assertPositiveInt(Number(session.serialOrStart), "Oracle SERIAL#");
    const target =
      session.instId && session.instId > 0
        ? `${id},${serialNum},@${assertPositiveInt(session.instId, "INST_ID")}`
        : `${id},${serialNum}`;
    return [
      {
        actionId: "ora_disconnect_post_tx",
        label: "Disconnect Session (POST_TRANSACTION)",
        description: "Waits for ongoing transaction to commit/rollback before disconnecting.",
        dangerLevel: "cancel",
        sql: `ALTER SYSTEM DISCONNECT SESSION '${escSqlLiteral(target)}' POST_TRANSACTION;`,
      },
      {
        actionId: "ora_kill_immediate",
        label: "Kill Session (IMMEDIATE)",
        description: "Marks session killed and rolls back immediately.",
        dangerLevel: "kill",
        sql: `ALTER SYSTEM KILL SESSION '${escSqlLiteral(target)}' IMMEDIATE;`,
      },
    ];
  }

  // SQL Server
  return [
    {
      actionId: "mssql_kill",
      label: "KILL Session",
      description: `Terminates SPID ${id} and rolls back any open transaction.`,
      dangerLevel: "kill",
      sql: `KILL ${id};`,
    },
    {
      actionId: "mssql_statusonly",
      label: "Check Rollback Progress (WITH STATUSONLY)",
      description: `Reports rollback progress for an already-killed SPID ${id}.`,
      dangerLevel: "cancel",
      sql: `KILL ${id} WITH STATUSONLY;`,
    },
  ];
}
