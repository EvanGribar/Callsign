# Callsign AI-Native SDLC: Final Architecture & Baseline

## Architecture

Callsign keeps a **zero-additional-cost, provider-independent** engineering workflow:
- Existing **Codex** and **Claude Code** sessions perform repository maintenance, review, and investigation directly.
- **No** external agent orchestration framework (`gh-aw`, Evergreen, Central Agentic Ops), Copilot subscription, or separate API inference credentials are used.
- Deterministic local and CI checks remain the sole automated gates.

## Baseline & Verification Results (2027-01-01)

Measured on Callsign `1.0.2` (`Node v24.24.0`, `pnpm@10.28.0`, branch `nightly`) locally on macOS and in CI:

| Check | Result | Command |
| :--- | :--- | :--- |
| Typecheck (`packages/cli`, `packages/runtime`) | Pass | `pnpm verify` |
| Vitest unit/integration suite | Pass — 87 test files, 1,242 tests passed (2 skipped) | `pnpm verify` |
| Skill compatibility & plugins | Pass — 29 documented commands/options (`1.0.2`), 13 release records | `pnpm skills:check` |
| Agent docs sync | Pass | `node scripts/check-agent-docs.mjs` |
| Workflow security hardening | Pass — 8 workflows OK | `node scripts/check-workflows.mjs` |
| Runtime dependency-free & bundle budgets | Pass — dependency-free, 14 bundle sizes within budget | `pnpm bench:runtime:check` |
| CLI scale benchmark smoke | Pass — 6/6 unit tests + smoke run ok | `pnpm bench:cli-scale:check` |
| Maintenance benchmark | Pass — results are up to date | `node benchmark/maintenance/run.mjs --check` |
| Lifecycle reference e2e | Pass — 8/8 tests | `pnpm lifecycle:e2e` |
| Public demo test | Pass — 1/1 test | `pnpm demo:test` |
| Script unit tests (incl. `project-changes`) | Pass in CI — included in `pnpm verify` (the 7 macOS installer test failures are fixed by #374) | `node --test "scripts/test/*.test.mjs"` |
| Additional CI inference cost | **$0 / 0 tokens** | Deterministic CI only |

## Retained Improvements

1. **Unified agent instructions & gates:** `AGENTS.md` + scoped `packages/*/AGENTS.md` + `runtimes/AGENTS.md` with thin `CLAUDE.md` delegates; `pnpm verify` and `pnpm verify:full`.
2. **Structured issue & PR templates:** `.github/ISSUE_TEMPLATE/goal.yml`, `bug_report.yml`, `config.yml`, and `.github/PULL_REQUEST_TEMPLATE.md`.
3. **Repo-native knowledge index:** `docs/knowledge/README.md`, `docs/knowledge/invariants-and-evidence.md`, and `docs/knowledge/agent-procedures.md`.
4. **Deterministic change projection:** `scripts/project-changes.mjs` (`pnpm project:changes --base origin/nightly`) + unit tests in `scripts/test/project-changes.test.mjs`.
5. **Windows benchmark portability:** Replaced Unix-only `> /dev/null` redirection in `bench:runtime:check` and `bench:cli-scale:check` with a portable Node `execFileSync` call.

## Cost Summary

| Component | Monthly Cost | Actions Minutes Impact |
| :--- | :--- | :--- |
| Issue/PR templates, knowledge index, SDLC docs | $0 | 0 min |
| `scripts/project-changes.mjs` (local CLI) | $0 | 0 min |
| Existing deterministic CI (`ci.yml`, `codeql.yml`, `audit.yml`) | $0 (public OSS repo) | Existing baseline |

## Product Direction Note

Callsign itself remains focused on deterministic error-code lifecycle management for developers and agents. The `callsign context` and `callsign diff --markdown` recipes for third-party workflows now live in [docs/agents.md](../agents.md#investigate-an-error-and-summarize-a-pull-request), and the runtime and CLI scale benchmark harnesses live in [`benchmark/runtime`](../../benchmark/runtime/README.md) and [`benchmark/cli-scale`](../../benchmark/cli-scale/README.md).
