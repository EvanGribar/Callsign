# Callsign AI-Native SDLC: Implementation Plan, Baseline & Costs

## Baseline Measurements (2026-12-18)

Measured locally on Windows (`Node >=22.12`, `pnpm@10.28.0`, Callsign `0.6.0`, branch `chore/ai-native-sdlc-foundation`):

| Metric | Baseline Value | Source |
| :--- | :--- | :--- |
| Typecheck (`packages/cli`, `packages/runtime`) | Pass | `pnpm verify` |
| Vitest unit/integration suite | 52 test files, 723 tests passed (33.32s) | `pnpm verify` |
| Full local `pnpm verify` wall time | 48s | `pnpm verify` |
| Skill compatibility check | 34 documented commands/options; 6 release records satisfied | `scripts/skill-compat.mjs` |
| Agent plugins check | OK (`callsign 0.6.0`, skills `callsign`, `callsign-setup`) | `scripts/check-plugins.mjs` |
| Agent docs sync check | OK | `scripts/check-agent-docs.mjs` |
| Workflow security check | 6 workflows OK | `scripts/check-workflows.mjs` |
| Runtime dependency-free & bundle budgets | Dependency-free; 14 bundle sizes within budget | `node benchmark/runtime/run.mjs --check` |
| Maintenance benchmark | Pass — results are up to date | `node benchmark/maintenance/run.mjs --check` |
| CI failure investigation time | Unavailable (not historically instrumented) | — |
| PR repair success rate | Unavailable (no automated PR repair deployed) | — |
| Inference consumption (CI) | $0 / 0 tokens (no AI workflows active in CI) | `.github/workflows/` |

> Unavailable metrics are explicitly recorded as unavailable rather than fabricated.

## Phased Rollout

### Phase 1: Discovery & Baseline (Complete)
- Audited repo layout, `.github/workflows/`, `scripts/`, `docs/`, `AGENTS.md`, `.claude/`, `skills/`, `plugins/`, and baseline checks.
- Verified current GitHub Next catalog and produced [adoption-matrix.md](adoption-matrix.md).

### Phase 2: Foundation (Implemented)
- Standardized `AGENTS.md` + scoped `packages/*/AGENTS.md` + `runtimes/AGENTS.md` with thin `CLAUDE.md` delegates.
- Added unified `pnpm verify` and `pnpm verify:full` gates in `package.json` and documented them in `docs/development.md`.
- Established repo-native knowledge index (`docs/knowledge/README.md`), invariant-to-evidence map (`docs/knowledge/invariants-and-evidence.md`), and security/governance rules (`docs/ai-sdlc/security-and-governance.md`).

### Phase 3: Development & Review (Implemented)
- Added goal-driven GitHub Issue Forms (`.github/ISSUE_TEMPLATE/goal.yml`, `bug_report.yml`, `config.yml`).
- Added portable agent procedures index (`docs/knowledge/agent-procedures.md`).
- Added deterministic change-review projection script (`scripts/project-changes.mjs`) + unit tests (`scripts/test/project-changes.test.mjs`) to surface risk class, critical paths, touched areas, and required verification commands.

### Phase 4: Real `gh-aw` Pilot Prepared (Blocked on Entitlement/Secret)
- Installed official `github/gh-aw` `v1.4.8` locally on Windows.
- Authored manually triggered, read-only `.github/workflows/doc-drift.md` and compiled `doc-drift.lock.yml` via `gh aw compile --validate --strict` (0 warnings).
- Verified compiled workflow passes Callsign's own `node scripts/check-workflows.mjs` (**7/7 workflows ok**), with top-level `permissions: {}`, full 40-char SHA pins, container digest pins, `threat_detection: enabled`, and `safe-outputs` limited to `create-issue` (max 1).
- **Effective job-level permissions in `doc-drift.lock.yml`:** `agent` and `detection` run with `contents: read` only (no write access); `safe_outputs` holds `issues: write` only (max 1 issue); `activation` holds `actions: read`, `contents: read`, `id-token: write`, `issues: write`; `conclusion` holds `actions: read`, `checks: read`, `id-token: write`, `issues: write`, `pull-requests: read`.
- **Reproducibility / drift check:** Re-compile with the pinned compiler version (`gh aw` `v1.4.8`) via `gh aw compile .github/workflows/doc-drift.md --validate --strict` and check `git diff --exit-code .github/workflows/doc-drift.lock.yml` whenever `doc-drift.md` is edited.
- **Exact maintainer action required to execute live:** Add a `COPILOT_GITHUB_TOKEN` fine-grained PAT secret (not a `gho_` user OAuth token) — or switch `engine:` to a BYOK provider secret (`ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / `GEMINI_API_KEY`) — then manually trigger **Actions → doc-drift → Run workflow**. Note: `GET /user/copilot` returning 404 via the CLI token does **not** definitively prove absence of a Copilot subscription; verify entitlement directly in GitHub account billing/settings. Until authorized and dispatched, `doc-drift` triggers **0 automatic runs and $0 billable usage**.

## Cost & Operational Estimates

| Component | Est. Monthly Cost | Actions Minutes Impact | Maintenance Overhead |
| :--- | :--- | :--- | :--- |
| Issue templates (`.github/ISSUE_TEMPLATE/`) | $0 | 0 min | Negligible |
| Knowledge index & governance docs | $0 | 0 min | Low (update when invariants change) |
| `scripts/project-changes.mjs` (local CLI) | $0 | 0 min (optional in CI: ~5s/PR) | Low (zero deps, unit tested) |
| Existing deterministic CI (`ci.yml`, `codeql.yml`, `audit.yml`) | $0 (public OSS repo) | Existing baseline | Already automated |
| *Future optional* `gh-aw` triage pilot | Variable (depends on chosen engine secret) | ~1–3 min/triggered issue | Medium (monitor prompt drift & false positives) |

## Callsign Product Integration Opportunities (Separate from Internal SDLC)

These are **product** ideas to keep clearly separated from Callsign's internal tooling; do not expand Callsign into a general-purpose observability or agent platform:

1. **Error-code-aware CI failure summaries for `gh-aw`:** Document how Callsign's existing `callsign context` and `callsign diff --markdown` JSON/Markdown outputs plug directly into users' GitHub Agentic Workflows for deterministic error investigation.
2. **PR error-contract projections:** Extend `callsign diff --markdown` docs/examples to highlight added, retired, relocated, and modified error contracts for human and agent PR review (without requiring a separate visualization platform).
3. **Agent debugging benchmark reproducibility:** Keep `benchmark/` strictly deterministic and document how third-party teams can benchmark error-code lookup vs raw log grep using Callsign's incident suite.
4. **Real OSS integration testing:** Continue expanding `benchmark/compat/` (already scheduled monthly in `compat.yml`) rather than adding a separate experiment framework.
