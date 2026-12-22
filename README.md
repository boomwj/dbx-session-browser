# DBX Session Browser Extension

Live Session Browser for **PostgreSQL** (`>= 10`), **Oracle** (`V$` / `GV$` RAC / CDB-PDB `CON_ID`), **SQL Server** (`sys.dm_exec_*`), **MySQL family** (MySQL, MariaDB, TiDB, OceanBase, Doris, StarRocks), and **ClickHouse** (`system.processes`) packaged as two DBX plugins from one shared codebase:

1. **Universal Frontend-Only (`io.github.boomwj.session-browser`)** — `dist/io.github.boomwj.session-browser-1.0.3-universal.dbxp`
   - Zero sidecar `.exe`, cross-platform (`universal`), works over SSH tunnels / JumpServers / proxies / Entra / SSO.
   - Kill / Cancel generates engine-specific SQL with safety guardrails and **1-click Copy Kill SQL** for DBX Query Tab.
2. **Direct-Kill Windows Sidecar (`io.github.boomwj.session-browser-sidecar`)** — `dist/io.github.boomwj.session-browser-sidecar-1.0.3-windows-x64.dbxp`
   - Includes `bin/windows-x64/session-browser-sidecar.exe` (Bun-compiled TypeScript + `pg`, `oracledb` Thin mode, `tedious`, `mysql2`, native `fetch`) for direct TCP/HTTP Kill/Cancel execution with optional Windows DPAPI password storage, plus 1-click Copy Kill SQL fallback.

## Build & Package

```powershell
bun install
bun run typecheck
bun run package:all:current
bun test
```

## Install in DBX Desktop (Sideload)

1. Open **DBX** → **Plugin Center** → **Settings**.
2. Enable **Allow installing unsigned development packages** (Development-only unsigned packages).
3. Install either or both `.dbxp` files from `dist/`:
   - `dist/io.github.boomwj.session-browser-1.0.3-universal.dbxp`
   - `dist/io.github.boomwj.session-browser-sidecar-1.0.3-windows-x64.dbxp`
4. Open from any Connection right-click menu (**Session Browser**) or the App Toolbar / Command Palette.

## Publishing to DBX Marketplace (`t8y2/dbx-store`)

1. Push this repo to a public GitHub repository and push a version tag (e.g. `v1.0.3`) so `.github/workflows/release.yml` builds and attaches both `.dbxp` files to a GitHub Release.
2. Run `bun run store:metadata <github-owner>/<repo>` to print exact `sha256` & `size` values and update `store/candidates/*.json`.
3. Fork `t8y2/dbx-store` and open a Pull Request adding:
   - `publishers/boomwj.json` (from `store/publishers/boomwj.json`)
   - `candidates/io.github.boomwj.session-browser.json` and/or `candidates/io.github.boomwj.session-browser-sidecar.json` (from `store/candidates/`)
4. Wait for DBX maintainers to review and sign the `.dbxp` artifacts into the official catalog.
