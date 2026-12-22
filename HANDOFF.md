# Handoff: DBX Session Browser Extension — Phase 1 Multi-DB Expansion (MySQL Family + ClickHouse)

**Written:** 2026-12-18T00:52:27+07:00  
**Workspace:** `D:\Agentic-AI\DBX-Extension`

> **Freshness Notice:** All claims, file states, and upstream `t8y2/dbx` observations below were true at the timestamp above, but files, dependencies, and upstream code may have changed since then. Re-read modified files and run `bun run typecheck` / `bun test` before acting.

---

## 1. Current State & Goal

The next session should **complete Phase 1 Multi-DB support (`0.7.0`)** in `D:\Agentic-AI\DBX-Extension` and package both `.dbxp` variants (`universal` and `sidecar`).

- **Canonical project docs (read first):** [`CLAUDE.md`](./CLAUDE.md) (single source of truth; [`AGENTS.md`](./AGENTS.md) and [`GEMINI.md`](./GEMINI.md) point to it), [`README.md`](./README.md).
- **Last clean passing build:** `0.6.1` (`dist/local.session-browser-0.6.1-universal.dbxp`, `dist/local.session-browser-sidecar-0.6.1-windows-x64.dbxp`) — all 38 tests passed before Phase 1 edits began.
- **Working tree is mid-implementation** (will not typecheck cleanly until the remaining Phase 1 files are updated):
  - **Done:**
    1. Installed `mysql2@3.27.0` (`package.json`).
    2. `src/types/session.ts`: expanded `DbEngine` to `"postgres" | "oracle" | "sqlserver" | "mysql" | "clickhouse"`, widened `SessionRow.id`, `ConnectionProbe.selfId`, and `SidecarKillRequest.sessionId` to `number | string` (needed for ClickHouse `query_id` UUIDs), added `clickhouseProtocol?: "http" | "https"` to `SidecarTargetConfig`.
    3. `src/bridge/dbxBridge.ts`: `normalizeEngine()` now maps `mysql | mariadb | tidb | oceanbase | doris | starrocks -> "mysql"` and `clickhouse -> "clickhouse"`.
    4. `src/bridge/connectionFilter.ts`: added `ENGINE_DISPLAY_NAMES`, updated `countConnectionsByEngine()`, and added `getActiveDbTypeOptions()` for the dynamic `DB Type` dropdown (only `"All Connected"` + engines with `count > 0`).

---

## 2. Verified Technical Decisions & Constraints (from `/grill-me` + `/scrutinize`)

User approved the `/scrutinize`-refined **Phase 1 scope** (do **not** fake-alias `opengauss`, `kingbase`, `oceanbase-oracle`, `redshift`, or `dameng` onto PG/Oracle — those require separate engine-specific catalogs and were deferred):

1. **MySQL Family (`"mysql"` covering `mysql`, `mariadb`, `tidb`, `oceanbase`, `doris`, `starrocks`):**
   - Use **`SHOW FULL PROCESSLIST`** for session listing (`sql_risk.rs` allows `Statement::ShowProcessList`, and it works across all forks even without `PROCESS` privilege, matching `t8y2/dbx` `apps/desktop/src/lib/database/mysqlProcessList.ts`).
   - Current SQL: `Info` column from `SHOW FULL PROCESSLIST` (store full text in `extras.full_info` so `fetchSessionFullSql` needs no extra query).
   - Execution Plan: `host.plans:read` (`getPlanCapabilities` + `explainPlan` for `SELECT`/`WITH`).
   - Locks & Waits: optional `performance_schema` queries (`data_locks` / `events_waits_current`) wrapped in `try/catch` so MariaDB / TiDB / Doris / StarRocks / MySQL 5.7 degrade cleanly to `[]`.
   - Kill SQL: `KILL QUERY <id>;` and `KILL <id>;`.
   - Sidecar: `mysql2/promise` over Direct TCP (default port `3306`).
2. **ClickHouse (`"clickhouse"`):**
   - Session list: `SELECT query_id, user, current_database, address, elapsed, read_rows, read_bytes, memory_usage, is_initial_query, query FROM system.processes ORDER BY elapsed DESC LIMIT <limit>`.
   - `id` is `query_id` (string UUID); validate strictly with `/^[A-Za-z0-9._:-]+$/` before interpolating into SQL.
   - Waits & Stats tab: surface `read_rows`, `read_bytes`, `memory_usage` metrics; Locks & Plan: return empty/unavailable notice.
   - Kill SQL: `KILL QUERY WHERE query_id = '<id>' SYNC;` and `KILL QUERY WHERE query_id = '<id>';`.
   - Sidecar: native `fetch` against ClickHouse HTTP/HTTPS API (`http(s)://host:port/?user=...&password=...`, default port `8123`; note HTTP API cannot connect to native TCP port `9000`).
3. **SemVer:** Bump **`minor`** (`0.6.1 -> 0.7.0`) via `bun run bump:minor` + `bun run package:all:current` when finished.

---

## 3. Remaining Work Checklist

1. **`src/db/drivers.ts`**: Implement `"mysql"` and `"clickhouse"` branches in `buildProbeSql`, `buildSessionListSql`, `buildSingleSessionSqlQuery`, `fetchSessions`, `fetchSessionFullSql`, `fetchExecutionPlan`, `fetchSessionLocks`, `fetchSessionWaits`, and `getKillOptionsForSession` (making `id` handling safe for both `number` and `string`).
2. **`src/db/columns.ts` & `src/db/sqlFormatter.ts`**: Add `"mysql"` and `"clickhouse"` column definitions (`Conn ID` / `State` / `Command` / `Query ID` / `Read Rows` / `Read Bytes` / `Memory`) and formatter dialect mappings (`"mysql"`, `"sql"`).
3. **`sidecar/src/killExecutor.ts`**: Add `mysql2/promise` (`testSidecarConnection` + `executeSidecarKill`) and ClickHouse HTTP/HTTPS `fetch` (`SELECT 1` + `KILL QUERY WHERE query_id = ...`).
4. **`src/components/SidecarTargetPanel.vue`, `src/components/KillModal.vue`, `src/App.vue`**:
   - Default ports (`mysql: 3306`, `clickhouse: 8123`) and `clickhouseProtocol` (`http` / `https`) selector in `SidecarTargetPanel.vue`.
   - Dynamic `DB Type` dropdown in `App.vue` using `getActiveDbTypeOptions(connections)`.
   - String-safe `id` sorting in `App.vue` (`toggleSort` / `filteredSessions`).
5. **Tests & Verification**:
   - Add unit tests for MySQL & ClickHouse in `tests/drivers.test.ts`, `tests/columns.test.ts`, `tests/connectionFilter.test.ts`, `tests/sqlFormatter.test.ts`.
   - Update `CLAUDE.md` supported DB summary if needed.
   - Run `bun run typecheck`, `bun run bump:minor`, `bun run package:all:current`, `bun test`, and smoke-test `build/bin/windows-x64/session-browser-sidecar.exe`.

---

## 4. Suggested Skills

- **`code-discipline`** (`C:\Users\worachart_j\.agents\skills\code-discipline\SKILL.md`) — keep the remaining driver/UI changes minimal, clean, and verified.
- **`scrutinize`** (`C:\Users\worachart_j\.agents\skills\scrutinize\SKILL.md`) — optional sanity check on MySQL/ClickHouse edge cases after implementation.
