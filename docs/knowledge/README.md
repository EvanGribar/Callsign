# Callsign Knowledge Index

A curated, repository-native index for humans and coding agents (adapted from the WikiKB principle: **single source of truth in git, no duplicated prose, portable local retrieval**).

## Quick Navigation (Authoritative Sources)

| Topic | Authoritative Source |
| :--- | :--- |
| Agent quickstart & invariants | [`AGENTS.md`](../../AGENTS.md) |
| CLI internals & conventions | [`packages/cli/AGENTS.md`](../../packages/cli/AGENTS.md) |
| Runtime internals & zero-dep rules | [`packages/runtime/AGENTS.md`](../../packages/runtime/AGENTS.md) |
| Native runtimes (Python, Go, JVM, .NET, PHP, Ruby) | [`runtimes/AGENTS.md`](../../runtimes/AGENTS.md) |
| Architecture & how Callsign works | [`docs/how-it-works.md`](../how-it-works.md) |
| Module map, where to add things & decision records | [`docs/architecture.md`](../architecture.md) |
| Specification & schemas | [`docs/spec.md`](../spec.md), [`spec/schemas/`](../../spec/schemas/) |
| Security boundaries & threat model | [`docs/security.md`](../security.md), [`SECURITY.md`](../../SECURITY.md) |
| Development setup & commands | [`docs/development.md`](../development.md) |
| Compatibility & upgrade guarantees | [`docs/compatibility.md`](../compatibility.md), [`compat/`](../../compat/) |
| Agent integration docs | [`docs/agents.md`](../agents.md) |
| Release procedure | [`RELEASING.md`](../../RELEASING.md) |
| Invariant-to-evidence map | [`invariants-and-evidence.md`](invariants-and-evidence.md) |
| Portable agent procedures | [`agent-procedures.md`](agent-procedures.md) |
| AI-native SDLC plan & matrix | [`docs/ai-sdlc/adoption-matrix.md`](../ai-sdlc/adoption-matrix.md), [`docs/ai-sdlc/security-and-governance.md`](../ai-sdlc/security-and-governance.md) |

## Maintenance Rule

Link to existing authoritative docs instead of copying them here. If an invariant, schema, or release rule changes, update the authoritative file and verify `pnpm skills:check` / `pnpm verify`.
