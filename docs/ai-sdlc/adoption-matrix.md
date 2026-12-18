# GitHub Next Adoption Matrix for Callsign

Last verified via live GitHub API: **2026-12-18** (Callsign `v0.6.0`, branch `chore/ai-native-sdlc-foundation`).

Callsign uses a **zero-additional-cost, provider-independent** development environment powered by existing Codex and Claude Code sessions, deterministic scripts, and existing GitHub Actions CI. No external orchestration framework, Copilot subscription, or separate API inference credentials are required.

**Decision labels:**
- **Adopt now** — Zero-cost, compatible pattern or tool retained in-repo.
- **Adapt its principles** — Lightweight deterministic local counterpart retained instead of heavier or mismatched tool.
- **Defer** — Not adopted due to additional inference cost, insufficient incremental value, or repo scale.
- **Reject** — Archived, missing (404), unlicensed, redundant, or mismatched with Callsign's constraints.

---

## Primary Technologies Evaluated

| Technology | Repo Metadata (Verified 2026-12-18) | Retained in Callsign | Decision | Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **GitHub Agentic Workflows (`github/gh-aw`)** | Active, **MIT**, 5,861 stars, latest `v1.4.8` | Not installed (removed pilot workflow) | **Defer** | Requires separate inference credentials/API billing or a Copilot subscription; insufficient incremental value over existing Codex and Claude Code sessions + deterministic CI. |
| **Projections (`githubnext/projections`)** | Active, **MIT**, 1,355 stars, latest `v0.9.0` | Deterministic `scripts/project-changes.mjs` | **Adapt its principles** | Official viewer binary is heavier than needed; our zero-dep script covers risk classification, critical paths, and verification hints in <100ms. |
| **PDD Kit (`githubnext/pdd-kit`)** | Active, **MIT**, 38 stars | [`docs/knowledge/invariants-and-evidence.md`](../knowledge/invariants-and-evidence.md) | **Adapt its principles** | Formal verification (Verus/Rust) doesn't fit Callsign's TS/JS + 6-language runtime stack; existing Vitest, AJV schema, compat, and script checks provide executable evidence. |
| **Evergreen (`githubnext/evergreen`)** | Unarchived, **MIT**, 14 stars | Not adopted | **Defer** | Depends on separate CI inference and adds write-capable automation overhead not needed for a solo-maintained repository. |
| **WikiKB (`githubnext/wikikb`)** | Unarchived, `NOASSERTION` license, 30 stars, no releases | [`docs/knowledge/README.md`](../knowledge/README.md) | **Defer** | Splitting docs into a separate GitHub Wiki risks drift; unclear license and no published releases. |
| **Central Agentic Ops (`githubnext/gh-cao`)** | Active, **MIT**, 32 stars | Not adopted | **Defer** | Multi-repo control plane is unnecessary for a single monorepo with no continuous AI workflows. |
| **Crane (`githubnext/crane`)** | Unarchived, **no license**, 10 stars | Not adopted | **Reject** | No license for safe adoption and no active migration underway. |
| **Goal (`githubnext/goal`)** | **ARCHIVED**, **no license**, 10 stars | `.github/ISSUE_TEMPLATE/goal.yml` | **Reject (repo)** / **Adopt (template pattern)** | Official repo is archived with no license; structured Goal issue forms provide immediate cross-agent value at $0. |
| **Autoloop (`githubnext/autoloop`)** | **ARCHIVED**, **no license**, 84 stars | Not adopted | **Reject** | Repository is archived with no license. |
| **Agent Functions** | Research post (`githubnext.com/posts/agent-functions/`) | [`docs/knowledge/agent-procedures.md`](../knowledge/agent-procedures.md) | **Adapt its principles** | Maps directly onto existing `.claude/skills/` and npm scripts without custom orchestration. |
| **Knowledge Compressor** | Research post (`githubnext.com/posts/knowledge-compressor/`) | Not used | **Defer** | `AGENTS.md` is already 32 lines; do not apply lossy compression to authoritative invariants or specs. |

## Additional Catalog Evaluation

| Project / Concept | Verified Status | Decision | Rationale |
| :--- | :--- | :--- | :--- |
| **TestPilot (`githubnext/testpilot`)** | **ARCHIVED**, MIT, 561 stars | **Reject** | Archived; superseded by existing coding agents + Vitest. |
| **Discovery Agent (`githubnext/discovery-agent`)** | **404 Not Found** | **Reject** | Repository does not exist; Callsign already has `pnpm verify` / `callsign setup` / `doctor`. |
| **Continuous AI / Code Atlas / Canary / Integrity Filtering** | Design & security principles | **Adapt principles** | Reflected in deterministic-first checks, SHA pinning, least-privilege CI, and explicit human review. |
| **Repo Mind / SpecLang / Learning Sandbox / Enclaves / Sparkle Pills / Incremental CodeQL / Flat Data** | Research / out of scope | **Defer / Reject** | None solve an active bottleneck for a solo-maintained single monorepo. |
