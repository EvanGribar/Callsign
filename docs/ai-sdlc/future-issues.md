# Actionable Future GitHub Issues

Prepared drafts for justified next steps after the foundation PR lands. None of these are opened automatically to avoid noise.

## 1. Pilot a read-only `gh-aw` issue triage workflow
- **Type:** Goal / Experimental Pilot
- **Objective:** Evaluate `github/gh-aw` on Callsign with one narrowly scoped, read-only, event-driven workflow that classifies new issues (area, risk path, missing reproduction details) and posts a single suggestion without modifying code or labels.
- **Prerequisites:** Maintainer approval of AI engine secret, spending cap, and `gh extension install github/gh-aw`.
- **Verification:** `node scripts/check-workflows.mjs` passes on compiled `.lock.yml`; dry-run on 5 past issues shows >=80% useful triage and 0 policy violations.
- **Non-goals:** Autonomous PR creation, scheduled daily scans, modifying workflows or permissions.

## 2. Evaluate label-gated Evergreen PR maintenance (blocked on #1)
- **Type:** Goal / Deferred Pilot
- **Objective:** After the `gh-aw` pilot demonstrates low cost and high precision, test an opt-in `evergreen`-labeled workflow that investigates CI failures on non-critical paths only.
- **Constraints:** Max 2 repair attempts; forbidden paths per [`security-and-governance.md`](security-and-governance.md); human merge authority preserved.

## 3. Document `callsign context` & `callsign diff --markdown` integration with GitHub Agentic Workflows
- **Type:** Product Documentation Opportunity
- **Objective:** Add a concise recipe in `docs/agents.md` showing Callsign users how to call `callsign context` and `callsign diff --markdown` from their own `gh-aw` workflows for deterministic error investigation.
- **Non-goals:** Bundling an AI agent or workflow runner inside `@callsign/cli` or `@callsign/runtime`.

## 4. Evaluate bounded Autoloop experiment for `@callsign/runtime` size or CLI scan speed
- **Type:** Deferred Experiment
- **Objective:** Only if a concrete perf target exists, run a strictly bounded optimization experiment against `benchmark/runtime` or `benchmark/cli-scale` with read-only benchmark files.
- **Non-goals:** Modifying benchmark methodology or relaxing size/zero-dep invariants.
