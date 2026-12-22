## Summary

<!-- Describe what this PR changes and why. -->

## Type of change

- [ ] Bug fix
- [ ] New feature / DB engine support
- [ ] Documentation / CI / Tests

## Checklist

- [ ] Read `CLAUDE.md` and followed DBX `sql_risk.rs` constraints (single-statement, no trailing `;`, no unquoted `INTO` in PG/MSSQL, no blocked Oracle aliases)
- [ ] Used `queuedQueryData()` for all `host.data:read` calls
- [ ] Ran `bun run typecheck` (passed)
- [ ] Ran `bun run package:all:current` (passed)
- [ ] Ran `bun test` (all tests passed)
