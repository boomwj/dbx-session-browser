import mysql from "mysql2/promise";
import oracledb, { type OracleConnection } from "oracledb";
import { Client as PgClient } from "pg";
import { Connection as TediousConnection, Request as TediousRequest } from "tedious";
import {
  assertPositiveInt,
  escSqlLiteral,
  safeClickHouseQueryId,
} from "../../src/db/validators";
import type {
  SidecarKillRequest,
  SidecarKillResponse,
  SidecarTargetConfig,
  SidecarTestResponse,
} from "../../src/types/session";

async function withPgClient<T>(
  target: SidecarTargetConfig,
  password: string,
  fn: (client: PgClient) => Promise<T>,
): Promise<T> {
  const port = assertPositiveInt(target.port, "port");
  const connectWithSsl = async (ssl: boolean | { rejectUnauthorized: boolean }) => {
    const client = new PgClient({
      host: target.host,
      port,
      database: target.database || "postgres",
      user: target.username,
      password,
      ssl,
      connectionTimeoutMillis: 10000,
      statement_timeout: 15000,
    });
    client.on("error", () => undefined);
    await client.connect();
    return client;
  };

  let client: PgClient;
  if (target.sslMode === "disable") {
    client = await connectWithSsl(false);
  } else if (target.sslMode === "require") {
    client = await connectWithSsl({ rejectUnauthorized: false });
  } else {
    // "prefer": try TLS first, fall back to plaintext if server does not support SSL
    try {
      client = await connectWithSsl({ rejectUnauthorized: false });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/does not support ssl|ssl/i.test(msg)) {
        client = await connectWithSsl(false);
      } else {
        throw err;
      }
    }
  }
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function withOracleConnection<T>(
  target: SidecarTargetConfig,
  password: string,
  fn: (conn: OracleConnection) => Promise<T>,
): Promise<T> {
  const port = assertPositiveInt(target.port, "port");
  const dbName = target.database.trim();
  if (!dbName) throw new Error("Oracle Service Name or SID is required.");
  const connectString =
    target.oracleConnectMode === "sid"
      ? `(DESCRIPTION=(ADDRESS=(PROTOCOL=TCP)(HOST=${target.host})(PORT=${port}))(CONNECT_DATA=(SID=${dbName})))`
      : `${target.host}:${port}/${dbName}`;

  const conn = await oracledb.getConnection({
    user: target.username,
    password,
    connectString,
  });
  try {
    return await fn(conn);
  } finally {
    await conn.close().catch(() => undefined);
  }
}

function runTediousSql(
  target: SidecarTargetConfig,
  password: string,
  statement: string,
): Promise<string[]> {
  const port = assertPositiveInt(target.port, "port");
  return new Promise<string[]>((resolve, reject) => {
    const conn = new TediousConnection({
      server: target.host,
      authentication: {
        type: "default",
        options: {
          userName: target.username,
          password,
        },
      },
      options: {
        port,
        database: target.database || "master",
        encrypt: target.encrypt !== false,
        trustServerCertificate: target.trustServerCertificate !== false,
        connectTimeout: 10000,
        requestTimeout: 15000,
      },
    });

    const infoMessages: string[] = [];
    let settled = false;
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      conn.close();
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    conn.on("error", fail);
    conn.on("infoMessage", (info) => {
      if (info?.message) infoMessages.push(info.message);
    });

    conn.on("connect", (err) => {
      if (err) {
        fail(err);
        return;
      }
      const request = new TediousRequest(statement, (reqErr) => {
        if (settled) return;
        settled = true;
        conn.close();
        if (reqErr) {
          reject(reqErr);
          return;
        }
        resolve(infoMessages);
      });
      conn.execSql(request);
    });

    conn.connect();
  });
}

async function withMysqlConnection<T>(
  target: SidecarTargetConfig,
  password: string,
  fn: (conn: mysql.Connection) => Promise<T>,
): Promise<T> {
  const port = assertPositiveInt(target.port, "port");
  const baseConfig = {
    host: target.host,
    port,
    user: target.username,
    password,
    database: target.database || undefined,
    connectTimeout: 10000,
  };
  let conn: mysql.Connection;
  if (target.sslMode === "disable") {
    conn = await mysql.createConnection(baseConfig);
  } else if (target.sslMode === "require") {
    conn = await mysql.createConnection({ ...baseConfig, ssl: { rejectUnauthorized: false } });
  } else {
    // "prefer": try TLS first, fall back to plaintext if server does not support SSL
    try {
      conn = await mysql.createConnection({ ...baseConfig, ssl: { rejectUnauthorized: false } });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/does not support secure connection|ssl|tls/i.test(msg)) {
        conn = await mysql.createConnection(baseConfig);
      } else {
        throw err;
      }
    }
  }
  try {
    return await fn(conn);
  } finally {
    await conn.end().catch(() => undefined);
  }
}

async function runClickHouseQuery(
  target: SidecarTargetConfig,
  password: string,
  sql: string,
): Promise<string> {
  const port = assertPositiveInt(target.port, "port");
  const protocol = target.clickhouseProtocol === "https" ? "https" : "http";
  const host =
    target.host.includes(":") && !target.host.startsWith("[")
      ? `[${target.host}]`
      : target.host;
  const url = new URL(`${protocol}://${host}:${port}/`);
  if (target.database.trim()) {
    url.searchParams.set("database", target.database.trim());
  }
  const headers: Record<string, string> = {
    "Content-Type": "text/plain; charset=utf-8",
    "X-ClickHouse-User": target.username,
  };
  if (password) {
    headers["X-ClickHouse-Key"] = password;
  }
  const res = await fetch(url.toString(), {
    method: "POST",
    headers,
    body: sql,
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`ClickHouse HTTP ${res.status}: ${text.trim() || res.statusText}`);
  }
  return text;
}

export async function testSidecarConnection(
  target: SidecarTargetConfig,
  password: string,
): Promise<SidecarTestResponse> {
  const started = Date.now();
  if (target.engine === "postgres") {
    await withPgClient(target, password, (client) => client.query("SELECT 1"));
  } else if (target.engine === "oracle") {
    await withOracleConnection(target, password, (conn) => conn.execute("SELECT 1 FROM DUAL"));
  } else if (target.engine === "mysql") {
    await withMysqlConnection(target, password, (conn) => conn.query("SELECT 1"));
  } else if (target.engine === "clickhouse") {
    await runClickHouseQuery(target, password, "SELECT 1");
  } else {
    await runTediousSql(target, password, "SELECT 1");
  }
  const elapsedMs = Date.now() - started;
  return {
    ok: true,
    elapsedMs,
    message:
      target.engine === "clickhouse"
        ? `ClickHouse HTTP/HTTPS connection succeeded (${elapsedMs}ms).`
        : `Direct TCP connection succeeded (${elapsedMs}ms).`,
  };
}

export async function executeSidecarKill(
  req: SidecarKillRequest,
  password: string,
): Promise<SidecarKillResponse> {
  const { target, actionId } = req;

  if (target.engine === "clickhouse") {
    const queryId = safeClickHouseQueryId(req.sessionId);
    const escaped = escSqlLiteral(queryId);
    const sqlExecuted =
      actionId === "ch_kill_async"
        ? `KILL QUERY WHERE query_id = '${escaped}'`
        : `KILL QUERY WHERE query_id = '${escaped}' SYNC`;
    await runClickHouseQuery(target, password, sqlExecuted);
    return {
      ok: true,
      sqlExecuted: `${sqlExecuted};`,
      message: `Executed ${sqlExecuted} successfully.`,
    };
  }

  const sessionId = assertPositiveInt(req.sessionId, "sessionId");

  if (target.engine === "mysql") {
    const sqlExecuted =
      actionId === "mysql_kill_query" ? `KILL QUERY ${sessionId}` : `KILL ${sessionId}`;
    await withMysqlConnection(target, password, (conn) => conn.query(sqlExecuted));
    return {
      ok: true,
      sqlExecuted: `${sqlExecuted};`,
      message: `Executed ${sqlExecuted} successfully.`,
    };
  }

  if (target.engine === "postgres") {
    return withPgClient(target, password, async (client) => {
      const fn =
        actionId === "pg_cancel" ? "pg_cancel_backend" : "pg_terminate_backend";
      const sqlExecuted = `SELECT ${fn}(${sessionId});`;
      const res = await client.query(`SELECT ${fn}($1) AS ok`, [sessionId]);
      const ok = Boolean(res.rows[0]?.ok);
      return {
        ok,
        sqlExecuted,
        message: ok
          ? `${fn}(${sessionId}) succeeded.`
          : `${fn}(${sessionId}) returned false (session may have ended or requires higher privileges).`,
      };
    });
  }

  if (target.engine === "oracle") {
    const serial = assertPositiveInt(req.serialOrStart, "Oracle SERIAL#");
    return withOracleConnection(target, password, async (conn) => {
      const ident =
        req.instId && req.instId > 0
          ? `${sessionId},${serial},@${assertPositiveInt(req.instId, "INST_ID")}`
          : `${sessionId},${serial}`;
      const sqlExecuted =
        actionId === "ora_disconnect_post_tx"
          ? `ALTER SYSTEM DISCONNECT SESSION '${ident}' POST_TRANSACTION`
          : `ALTER SYSTEM KILL SESSION '${ident}' IMMEDIATE`;
      try {
        await conn.execute(sqlExecuted);
        return {
          ok: true,
          sqlExecuted: `${sqlExecuted};`,
          message: `Executed ${sqlExecuted} successfully.`,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/ORA-00031/i.test(msg)) {
          return {
            ok: true,
            sqlExecuted: `${sqlExecuted};`,
            message:
              "ORA-00031: Session marked for kill. Oracle PMON is rolling back the transaction in the background (watch KILLED status & Undo Blks).",
          };
        }
        throw err;
      }
    });
  }

  const sqlExecuted =
    actionId === "mssql_statusonly"
      ? `KILL ${sessionId} WITH STATUSONLY;`
      : `KILL ${sessionId};`;
  const statement =
    actionId === "mssql_statusonly"
      ? `KILL ${sessionId} WITH STATUSONLY`
      : `KILL ${sessionId}`;
  const infoMessages = await runTediousSql(target, password, statement);
  return {
    ok: true,
    sqlExecuted,
    message:
      actionId === "mssql_statusonly"
        ? "Checked rollback status."
        : `Executed KILL ${sessionId}.`,
    statusOnlyOutput: infoMessages.length ? infoMessages.join("\n") : undefined,
  };
}
