import { describe, expect, test } from "bun:test";
import { normalizeQueryRows } from "../src/bridge/dbxBridge";
import {
  buildLocksSql,
  buildProbeSql,
  buildSessionListSql,
  buildSingleSessionSqlQuery,
  buildWaitsSql,
  getKillOptionsForSession,
} from "../src/db/drivers";
import {
  parseEstimatedPlan,
  parseOracleSqlPlanRows,
  parsePostgresEstimatedPlan,
  pickCol,
} from "../src/db/planParsers";
import type { ConnectionProbe, SessionRow } from "../src/types/session";

const ORACLE_BLOCKED_WORDS = [
  "drop",
  "delete",
  "truncate",
  "alter",
  "update",
  "merge",
  "replace",
  "insert",
  "create",
];

function stripSingleQuotedLiterals(sql: string): string {
  return sql.replace(/'([^']|'')*'/g, "''");
}

function makeSession(overrides: Partial<SessionRow>): SessionRow {
  return {
    rowKey: "test:1",
    engine: "postgres",
    id: 42,
    serialOrStart: "100",
    username: "app_user",
    database: "prod",
    statusRaw: "active",
    statusCategory: "active",
    isBackground: false,
    isSelf: false,
    program: "psql",
    clientHost: "10.0.0.5",
    waitType: "",
    waitEvent: "",
    blockingBy: "",
    blockingIds: [],
    isBlocker: false,
    elapsedSeconds: 3,
    command: "SELECT",
    sqlId: "abc123XYZ",
    sqlChildNumber: 0,
    sqlPreview: "SELECT 1",
    extras: {},
    ...overrides,
  };
}

describe("DBX sql_risk.rs gate compliance", () => {
  const probe: ConnectionProbe = {
    selfId: 1,
    currentUser: "dba",
    currentDatabase: "prod",
    serverHost: "localhost",
    serverPort: 5432,
    oracleHasGvSession: true,
    oracleSupportsConId: true,
  };

  for (const engine of ["postgres", "oracle", "sqlserver", "mysql", "clickhouse"] as const) {
    const sess = makeSession({
      engine,
      id: engine === "clickhouse" ? "9d7a2b10-1234-4abc-9def-0123456789ab" : 42,
      instId: engine === "oracle" ? 2 : undefined,
    });
    const queries = [
      buildProbeSql(engine),
      buildSessionListSql(engine, 1000, probe),
      buildSingleSessionSqlQuery(sess),
      buildLocksSql(sess, probe),
      buildWaitsSql(sess, probe),
    ].filter(Boolean);

    test(`${engine} queries are single-statement without trailing semicolons`, () => {
      for (const sql of queries) {
        expect(sql.trim().endsWith(";")).toBe(false);
        expect(stripSingleQuotedLiterals(sql)).not.toContain(";");
      }
    });

    if (engine === "postgres" || engine === "sqlserver") {
      test(`${engine} queries contain no unquoted INTO token`, () => {
        for (const sql of queries) {
          expect(stripSingleQuotedLiterals(sql)).not.toMatch(/\binto\b/i);
        }
      });
    }

    if (engine === "oracle") {
      test("oracle queries contain no unquoted dangerous keywords", () => {
        for (const sql of queries) {
          const stripped = stripSingleQuotedLiterals(sql);
          for (const kw of ORACLE_BLOCKED_WORDS) {
            expect(stripped).not.toMatch(new RegExp(`\\b${kw}\\b`, "i"));
          }
        }
      });
    }
  }
});

describe("Kill SQL generation", () => {
  test("PostgreSQL cancel & terminate", () => {
    const opts = getKillOptionsForSession(makeSession({ engine: "postgres", id: 9876 }));
    expect(opts[0]?.sql).toBe("SELECT pg_cancel_backend(9876);");
    expect(opts[1]?.sql).toBe("SELECT pg_terminate_backend(9876);");
  });

  test("Oracle RAC disconnect & kill", () => {
    const opts = getKillOptionsForSession(
      makeSession({ engine: "oracle", id: 120, serialOrStart: "4455", instId: 2 }),
    );
    expect(opts[0]?.sql).toBe("ALTER SYSTEM DISCONNECT SESSION '120,4455,@2' POST_TRANSACTION;");
    expect(opts[1]?.sql).toBe("ALTER SYSTEM KILL SESSION '120,4455,@2' IMMEDIATE;");
  });

  test("SQL Server kill & statusonly", () => {
    const opts = getKillOptionsForSession(makeSession({ engine: "sqlserver", id: 58 }));
    expect(opts[0]?.sql).toBe("KILL 58;");
    expect(opts[1]?.sql).toBe("KILL 58 WITH STATUSONLY;");
  });

  test("MySQL kill query & kill connection", () => {
    const opts = getKillOptionsForSession(makeSession({ engine: "mysql", id: 77 }));
    expect(opts[0]?.sql).toBe("KILL QUERY 77;");
    expect(opts[1]?.sql).toBe("KILL 77;");
  });

  test("ClickHouse kill query sync/async and rejects unsafe query_id", () => {
    const qid = "9d7a2b10-1234-4abc-9def-0123456789ab";
    const opts = getKillOptionsForSession(makeSession({ engine: "clickhouse", id: qid }));
    expect(opts[0]?.sql).toBe(`KILL QUERY WHERE query_id = '${qid}' SYNC;`);
    expect(opts[1]?.sql).toBe(`KILL QUERY WHERE query_id = '${qid}';`);
    expect(() =>
      getKillOptionsForSession(makeSession({ engine: "clickhouse", id: "bad'; DROP TABLE x;--" })),
    ).toThrow(/Invalid ClickHouse query_id/);
  });
});

describe("Plan parsers", () => {
  test("Oracle V$SQL_PLAN rows parse into tree nodes", () => {
    const plan = parseOracleSqlPlanRows([
      { ID: 0, PARENT_ID: null, DEPTH: 0, OPERATION: "SELECT STATEMENT", COST: 12 },
      {
        ID: 1,
        PARENT_ID: 0,
        DEPTH: 1,
        OPERATION: "TABLE ACCESS",
        OPTIONS: "FULL",
        OBJECT_OWNER: "HR",
        OBJECT_NAME: "EMP",
        COST: 12,
        CARDINALITY: 100,
      },
    ]);
    expect(plan.kind).toBe("runtime");
    expect(plan.nodes).toHaveLength(2);
    expect(plan.nodes[1]?.objectName).toBe("HR.EMP");
  });

  test("Postgres JSON EXPLAIN parses recursively", () => {
    const plan = parsePostgresEstimatedPlan(
      [
        {
          Plan: {
            "Node Type": "Limit",
            "Total Cost": 15.5,
            "Plan Rows": 10,
            Plans: [
              {
                "Node Type": "Seq Scan",
                "Relation Name": "orders",
                Schema: "public",
                "Total Cost": 15.5,
                "Plan Rows": 500,
              },
            ],
          },
        },
      ],
      "json",
    );
    expect(plan.kind).toBe("estimated");
    expect(plan.nodes).toHaveLength(2);
    expect(plan.nodes[1]?.objectName).toBe("public.orders");
  });

  test("MySQL EXPLAIN FORMAT=JSON parses query_block into tree nodes", () => {
    const plan = parseEstimatedPlan(
      {
        query_block: {
          select_id: 1,
          cost_info: { query_cost: "12.50" },
          nested_loop: [
            {
              table: {
                table_name: "orders",
                access_type: "ref",
                key: "idx_customer_id",
                rows_examined_per_scan: 25,
                attached_condition: "(`orders`.`status` = 'OPEN')",
              },
            },
          ],
        },
      },
      "json",
    );
    expect(plan.kind).toBe("estimated");
    expect(plan.nodes).toHaveLength(2);
    expect(plan.nodes[0]?.operation).toBe("QUERY BLOCK");
    expect(plan.nodes[1]?.operation).toBe("REF");
    expect(plan.nodes[1]?.objectName).toBe("orders");
    expect(plan.nodes[1]?.options).toBe("key: idx_customer_id");
  });
});

describe("DBX queryData positional row normalization", () => {
  test("maps unknown[][] rows using column names", () => {
    const normalized = normalizeQueryRows(
      [{ name: "INST_ID" }, { name: "SESSION_ID" }, { name: "USERNAME" }, { name: "STATUS_RAW" }],
      [
        [1, 145, "SYSTEM", "ACTIVE"],
        [1, 146, "HR", "INACTIVE"],
      ],
    );
    expect(normalized).toEqual([
      { INST_ID: 1, SESSION_ID: 145, USERNAME: "SYSTEM", STATUS_RAW: "ACTIVE" },
      { INST_ID: 1, SESSION_ID: 146, USERNAME: "HR", STATUS_RAW: "INACTIVE" },
    ]);
  });

  test("Oracle session list toggles GV$TRANSACTION and GV$SQL columns by probe", () => {
    const withTx = buildSessionListSql("oracle", 500, {
      selfId: 1,
      currentUser: "SYSTEM",
      currentDatabase: "ORCL",
      serverHost: "localhost",
      serverPort: 1521,
      oracleHasGvSession: true,
      oracleHasTransaction: true,
    });
    expect(withTx).toContain("GV$TRANSACTION");
    expect(withTx).toContain("USED_UBLK");
    expect(withTx).toContain("GV$SQL");

    const withoutTxAndSql = buildSessionListSql("oracle", 500, {
      selfId: 1,
      currentUser: "SYSTEM",
      currentDatabase: "ORCL",
      serverHost: "localhost",
      serverPort: 1521,
      oracleHasGvSession: true,
      oracleHasTransaction: false,
      oracleHasSqlView: false,
    });
    expect(withoutTxAndSql).not.toContain("GV$TRANSACTION");
    expect(withoutTxAndSql).not.toContain("GV$SQL");
  });

  test("pickCol handles mixed-case column names such as Doris/StarRocks Db", () => {
    expect(pickCol({ Id: 10, User: "root", Db: "analytics", Command: "Query" }, "db")).toBe("analytics");
  });
});
