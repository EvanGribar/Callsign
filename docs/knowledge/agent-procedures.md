# Portable Agent Procedures

Adapted from the Agent Functions paradigm: define reusable, provider-independent procedures once so any coding agent (Claude Code, Codex, Gemini, Copilot, Cursor) executes the same workflow consistently.

| Procedure | Purpose | Primary Definition / Entry Point | Verification |
| :--- | :--- | :--- | :--- |
| **Configure Git pre-commit hooks** | Enforce path-scoped workflow, agent-docs, plugin, pinned-release, and typecheck gates before every commit | Automatic on `pnpm install` (sets local `core.hooksPath` to `.githooks`), or run `pnpm prepare` manually | `git config --local --get core.hooksPath` outputs `.githooks` |
| **Verify local changes** | Run the right deterministic verification gate for touched files | `pnpm verify` (includes script tests) / `pnpm verify:full` (adds CLI-scale smoke and broader checks); Claude wrapper: [`.claude/skills/verify/SKILL.md`](../../.claude/skills/verify/SKILL.md) | Exit code 0 + exact command summary |
| **Pre-PR review** | Two-lens review (correctness/determinism + security/hardening) | Claude wrapper: [`.claude/skills/review/SKILL.md`](../../.claude/skills/review/SKILL.md); Risk checklist: [`scripts/project-changes.mjs`](../../scripts/project-changes.mjs) | Severity-grouped findings with `file:line` |
| **Project changes** | Summarize risk class, critical paths, schemas, workflows, and verification commands for a diff | `pnpm project:changes --base origin/nightly` (or `--json` / `--markdown`) | Deterministic Markdown or JSON output |
| **Sync skills & agent docs** | Keep `skills/`, `plugins/callsign/`, `docs/agents.md`, and `agents-snippet.ts` aligned | `pnpm skills:sync` | `pnpm skills:check` |
| **Check workflow hardening** | Verify SHA pinning, top-level `permissions:` and concurrency, runner job timeouts, no `pull_request_target`, no `run:` injection | `node scripts/check-workflows.mjs` | `check-workflows: N workflows ok` |
| **Prepare a release** | Version alignment, tarball verification, pinned release checks | [`RELEASING.md`](../../RELEASING.md) | `release.yml` + `verify-tarball-install.mjs` |
| **Add / update a native runtime** | Implement runtime parity + tests + e2e | [`runtimes/AGENTS.md`](../../runtimes/AGENTS.md) | Language test suite + `scripts/languages-e2e.mjs` |
| **Investigate a bug or regression** | Reproduce with minimal failing test, fix root cause, verify no code swaps | See [`.github/ISSUE_TEMPLATE/bug_report.yml`](../../.github/ISSUE_TEMPLATE/bug_report.yml) | New regression test + `pnpm verify` |

## Rules for All Procedures
- Never skip repository Git hooks (`git commit --no-verify` / `-n`); if `.githooks/pre-commit` fails, fix the reported issue or re-run `pnpm prepare` if hooks are not configured.
- Always state which checks were **not** run (e.g., cross-OS matrix, Next.js version matrix, native runtimes).
- Never modify tests, benchmarks, or security checks just to make a procedure pass.
- Do not duplicate full prompt text across multiple tool-specific directories; wrap or link to the single procedure above.
