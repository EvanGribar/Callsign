# Callsign AI-Native SDLC: Final Architecture & Baseline

## Architecture

Callsign keeps a **zero-additional-cost, provider-independent** engineering workflow:
- Existing **Codex** and **Claude Code** sessions perform repository maintenance, review, and investigation directly.
- **No** external agent orchestration framework (`gh-aw`, Evergreen, Central Agentic Ops), Copilot subscription, or separate API inference credentials are used.
- Deterministic local and CI checks remain the sole automated gates.

## Baseline & Verification Results (2026-12-18)

Measured locally on Windows (`Node >=22.12`, `pnpm@10.28.0`, Callsign `0.6.0`, branch `chore/ai-native-sdlc-foundation`):

| Check | Result | Command |
| :--- | :--- | :--- |
| Typecheck (`packages/cli`, `packages/runtime`) | Pass | `pnpm verify` |
| Vitest unit/integration suite | Pass — 52 test files, 723 tests | `pnpm verify` |
| Skill compatibility & plugins | Pass — 34 commands/options (`0.6.0`), 6 release records | `pnpm skills:check` |
| Agent docs sync | Pass | `node scripts/check-agent-docs.mjs` |
| Workflow security hardening | Pass — 6 workflows OK | `node scripts/check-workflows.mjs` |
| Runtime dependency-free & bundle budgets | Pass — dependency-free, 14 bundle sizes within budget | `pnpm bench:runtime:check` |
| CLI scale benchmark smoke | Pass — 4/4 unit tests + smoke run ok | `pnpm bench:cli-scale:check` |
| Maintenance benchmark | Pass — results are up to date | `node benchmark/maintenance/run.mjs --check` |
| Lifecycle reference e2e | Pass — 8/8 tests | `pnpm lifecycle:e2e` |
| Public demo test | Pass — 1/1 test | `pnpm demo:test` |
| Script unit tests (incl. `project-changes`) | Pass — included in `pnpm verify` | `node --test "scripts/test/*.test.mjs"` |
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

Callsign itself remains focused on deterministic error-code lifecycle management for developers and agents. Documenting how users invoke existing `callsign context` and `callsign diff --markdown` outputs from their own workflows requires no changes to `@callsign-dev/cli` or `@callsign-dev/runtime`.
