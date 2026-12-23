# Contributing to `cygaco/vladz`

VladZ runs inside your own Claude Code with zero external network calls and zero npm dependencies (Node 22+ built-ins only). Pull requests that strengthen safety checks, cross-platform installation, or launch-readiness auditing are welcome.

## Good First Issues (3 Clear Starting Paths)

1. **Verify macOS and Linux installer support:** Run `npm test` and `node install/install.mjs --dry-run` on macOS or Linux with Node 22+, confirm symlink and path behavior, and document verified platforms in `README.md`.
2. **Add static launch-readiness checks with unit tests:** Extend `helper/src/audit-launch.js` with new safe static detectors (for example, additional framework metadata or browser-secret patterns) and cover each case in `helper/test/audit.test.js`.
3. **Expand Supabase SQL RLS edge-case detection:** Add test fixtures and parser coverage in `helper/src/audit-sql.js` and `helper/test/audit.test.js` for additional PostgreSQL policy syntax variants.

## Local Verification Before Opening a Pull Request

Run both test suites (installer + local MCP helper):

```bash
npm test
```

Both suites run completely offline against temporary folders and a local stand-in for `claude`, leaving your real Claude config folder untouched.

## Guidelines

- Keep `install/` and `helper/` zero-dependency (Node 22+ standard library only).
- Keep all agent prose and helper messages in calm, plain English without em-dashes or hype.
- Never log or print `.env` values or commit real secrets in test fixtures.
- To report a security issue privately, follow [SECURITY.md](SECURITY.md).
