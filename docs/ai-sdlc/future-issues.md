# Actionable Future Ideas (Non-SDLC / Optional)

These are optional product documentation or benchmark ideas preserved for future consideration. None require additional CI orchestration or inference credentials.

## 1. Document `callsign context` & `callsign diff --markdown` for third-party CI & agent workflows
- **Type:** Product Documentation Opportunity
- **Objective:** Add a concise recipe in `docs/agents.md` showing Callsign users how to consume existing `callsign context` and `callsign diff --markdown` outputs in their own CI or coding-agent workflows for deterministic error investigation.
- **Non-goals:** Bundling an AI agent, workflow runner, or orchestration framework inside `@callsign-dev/cli` or `@callsign-dev/runtime`.

## 2. Targeted runtime bundle-size or CLI scan-speed benchmarks
- **Type:** Optional Engineering Goal
- **Objective:** When a concrete performance target arises, use existing `benchmark/runtime` or `benchmark/cli-scale` harnesses via a normal Codex or Claude Code session with read-only benchmark methodology.
- **Non-goals:** Modifying benchmark methodology or relaxing size/zero-dep invariants.
