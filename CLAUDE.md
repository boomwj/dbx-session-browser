# CLAUDE.md

Canonical instructions (**single source of truth**) for all AI coding agents (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`) working in `D:\Agentic-AI\DBX-Extension`.

## What this is

Live Session Browser for PostgreSQL (`>= 10`), Oracle (`V$` / `GV$` RAC, CDB/PDB `CON_ID`, `V$TRANSACTION`), SQL Server (`sys.dm_exec_*`), MySQL family (MySQL, MariaDB, TiDB, OceanBase, Doris, StarRocks), and ClickHouse (`system.processes`), shipped as two DBX Desktop plugins (`.dbxp` zip) built from one shared codebase. See `README.md` for sideloading steps; `HANDOFF.md` is historical design context (stale vs. current code).

## Commands (Bun + PowerShell, Windows)

```powershell
bun install
bun run typecheck                 # vue-tsc --noEmit (checks src/, sidecar/, scripts/)
bun test                          # all tests (drivers.test.ts + sidecar.test.ts)
bun test tests/drivers.test.ts    # single file
bun test -t "name"                # single test by name
bun run dev                       # vite dev server (UI only; needs DBX host bridge to query)
bun run bump                      # SemVer patch bump across package.json + both manifests
bun run bump:minor                # SemVer minor bump (resets patch to 0)
bun run bump:major                # SemVer major bump (resets minor/patch to 0)
bun run package:universal         # bumps patch + builds -> dist/io.github.boomwj.session-browser-<ver>-universal.dbxp
bun run package:sidecar           # bumps patch + builds UI & exe -> dist/*-windows-x64.dbxp
bun run package:all               # bumps patch once + builds both .dbxp variants
bun run package:all:current       # builds both .dbxp variants at current bumped version (use after bump:minor/major)
```

**Semantic Versioning (SemVer 2.0.0) rule:** Every build/package must bump the version across `package.json`, `manifests/manifest.universal.json`, and `manifests/manifest.sidecar.json` via `scripts/bump-version.mjs` (`patch | minor | major | prepatch | preminor | premajor | prerelease | <x.y.z[-pre]>`, optional `--preid=<id>`):
- **`MAJOR` (`X.0.0`):** Breaking changes (plugin `id`, incompatible manifest/permissions, breaking sidecar JSON-RPC contract, or raising `engines.dbx` / `engines.host_api` major floor).
- **`MINOR` (`0.Y.0`):** Backward-compatible new features (new DB engine, new UI tab/filter/column, new sidecar RPC method).
- **`PATCH` (`0.0.Z`):** Backward-compatible bug fixes, SQL/UI tweaks, or packaging fixes (default on `package:*`).
- **`PRERELEASE` (`x.y.z-rc.N`):** Pre-release test builds (`--preid=alpha|beta|rc`).
`sidecar/src/index.ts` imports `version` directly from `manifests/manifest.sidecar.json` so `plugin/initialize` always matches the manifest.

No linter configured. Always run `bun run typecheck`, `bun run package:all`, and `bun test` after editing `src/`, `sidecar/`, or `manifests/`.

## Architecture

**Two variants, one UI.** `vite.config.ts` injects `__PLUGIN_VARIANT__` (`"universal" | "sidecar"`) via `--mode`; `src/App.vue` passes it to `src/components/KillModal.vue` to switch Kill behavior. Outputs go to `build/ui-universal` / `build/ui-sidecar`. `scripts/package.mjs <variant>` zips the matching `manifests/manifest.<variant>.json` + `assets/` + built `ui/` (+ sidecar exe for sidecar) and writes deterministic SHA-256 `checksums.json`. Version and plugin ID come from `manifests/manifest.*.json`.

**Frontend (`src/`)** — Vue 3 + TypeScript running in a DBX sandboxed iframe (`PluginBridgeTheme` tokens):
- `src/bridge/dbxBridge.ts`: wrapper over `window.dbxPlugin` (`queryData`, `getConnections`, `getPlanCapabilities`, `explainPlan`, `storage`, `copy`). **Always** use `queuedQueryData()` — it normalizes DBX's positional `rows: unknown[][]` via `columns[i].name` and caps concurrency at **2** (DBX rejects >4 concurrent bridge queries).
- `src/db/drivers.ts`: per-engine SQL builders, capability probing, graceful privilege fallbacks (`GV$SESSION` → `V$SESSION`, `GV$TRANSACTION` optional, `CON_ID` guarded on Oracle <12c, SQL Server own-SPID fallback without `VIEW SERVER STATE`), and Kill SQL generators.
- `src/db/planParsers.ts`: parses Oracle `GV$/V$SQL_PLAN` rows, PG estimated `EXPLAIN` JSON, and SQL Server `ShowPlanXML`.
- `src/types/session.ts`: shared types imported by both `src/` and `sidecar/src/`.
- `src/components/KillModal.vue`: self-session / background-session guardrails, batch-kill opt-in, Copy Kill SQL, and sidecar direct-TCP form.

**Sidecar (`sidecar/src/`)** — Bun-compiled Windows `.exe` (`stdio-jsonl` JSON-RPC 2.0):
- `sidecar/src/index.ts`: handles `plugin/initialize`, `credentials/hasSaved`, `credentials/clearSaved`, `session/kill`.
- `sidecar/src/killExecutor.ts`: opens direct TCP connections (`pg`, `oracledb` Thin mode, `tedious`) using user-prompted credentials (does not traverse DBX SSH tunnels, JumpServers, proxies, or SSO). Treats Oracle `ORA-00031: session marked for kill` as success while PMON rolls back undo (`KILLED`/`SNIPED` + `USED_UBLK`).
- `sidecar/src/dpapiStore.ts`: optional Windows DPAPI persistence under `DBX_PLUGIN_DATA_DIR`, passing plaintext/ciphertext via PowerShell stdin/stdout as Base64 to preserve UTF-8 passwords and keep secrets off command lines.

## Hard DBX Platform Constraints (`sql_risk.rs` & Packaging)

- `host.data:read` is strictly read-only and never exposes passwords. Every query in `src/db/drivers.ts` must be a **single statement without a trailing semicolon**:
  - **PostgreSQL / SQL Server:** reject any unquoted `INTO` token.
  - **Oracle:** parses via `GenericDialect`; avoid unquoted keywords (`drop`, `delete`, `truncate`, `alter`, `update`, `merge`, `replace`, `insert`, `create`) as column aliases.
- Installing unsigned `.dbxp` archives requires enabling **Development-only unsigned packages** in DBX Plugin Center → Settings.
- `dist/`, `build/`, and `node_modules/` are gitignored; `.dbxp` files in `dist/` are generated artifacts.
