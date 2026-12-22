# Contributing to DBX Session Browser

Thank you for contributing! Before opening a pull request, please read [`CLAUDE.md`](./CLAUDE.md) for architecture details and DBX platform constraints.

## Development Setup

Requirements: [Bun](https://bun.sh/) on Windows (for full sidecar + DPAPI tests) or macOS/Linux (for universal frontend work).

```powershell
bun install
bun run typecheck
bun run package:all:current
bun test
```

## Key Platform Rules

1. **DBX `sql_risk.rs` read-only gate (`src/db/drivers.ts`):**
   - Every query sent via `host.data:read` must be a **single statement without a trailing semicolon**.
   - PostgreSQL / SQL Server queries must not contain any unquoted `INTO` token.
   - Oracle queries must not use unquoted DDL/DML keywords (`drop`, `delete`, `truncate`, `alter`, `update`, `merge`, `replace`, `insert`, `create`) as column aliases.
2. **Bridge query queue (`src/bridge/dbxBridge.ts`):**
   - Always use `queuedQueryData()` (normalizes positional `unknown[][]` rows and caps concurrency at 2).
3. **XSS safety:**
   - Never use `v-html` for SQL statements, object names, or execution plans.
4. **SemVer (`package.json` & `manifests/`):**
   - Do not bump `package.json` or `manifests/*.json` in feature/bugfix PRs unless coordinated for a release; maintainers handle version bumps and tags.

## Pull Request Process

1. Fork `boomwj/dbx-session-browser` and create a feature branch from `main`.
2. Add or update unit tests in `tests/` for any new SQL builder, parser, UI helper, or sidecar behavior.
3. Ensure `bun run typecheck`, `bun run package:all:current`, and `bun test` all pass.
4. Open a Pull Request against `main` and fill out the PR template.
