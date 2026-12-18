# GitHub Next Adoption Matrix for Callsign

Last verified via live GitHub API & local tooling: **2026-12-18** (Callsign `v0.6.0`, branch `chore/ai-native-sdlc-foundation`).

This matrix distinguishes **actual tool integrations** from **adapted principles**, grounded in verified repository metadata, licenses, release assets, and live repo entitlements (`EvanGribar/Callsign`: `has_wiki: true`, `private: false`, **0 Actions secrets**, **0 Actions variables**, `GET /user/copilot` → 404).

**Decision labels:**
- **Adopt now** — Working integration or pattern in-repo with $0 recurring cost and passing checks.
- **Pilot (prepared)** — Official tooling installed & compiled workflow validated; blocked on maintainer secret/entitlement for live execution.
- **Adapt its principles** — Lightweight deterministic local counterpart adopted instead of heavier or mismatched tool.
- **Defer** — Valid, unarchived project not yet justified at current repo scale or blocked on prerequisite pilot.
- **Reject** — Archived, missing (404), unlicensed, redundant, or mismatched with Callsign's constraints.

---

## Primary Technologies Evaluated

| Technology | Repo Metadata (Verified 2026-12-18) | Integration Status | Operational Cost / Auth | Decision | Evidence & Rationale |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **GitHub Agentic Workflows (`github/gh-aw`)** | Active, **MIT**, 5,861 stars, latest **`v1.4.8`** (pushed 2026-12-18) | **Real integration prepared & compiled** (`.github/workflows/doc-drift.md` → `doc-drift.lock.yml`) | Requires `COPILOT_GITHUB_TOKEN` (fine-grained PAT, not `gho_`), org-billed `copilot-requests: write`, or BYOK secret. Manual `workflow_dispatch` only = **$0 idle**. | **Pilot (prepared)** | `gh aw compile --validate --strict` passed with **0 warnings**; `node scripts/check-workflows.mjs` passed (**7/7 workflows ok**); top-level `permissions: {}`, full 40-char SHA pins & container digests, built-in threat detection. |
| **Projections (`githubnext/projections`)** | Active, **MIT**, 1,355 stars, latest **`v0.9.0`** (pushed 2026-12-18; ships `gh-projections-windows-amd64.exe` + Sigstore) | Custom deterministic zero-dep script (`scripts/project-changes.mjs`) hardened in Phase 2 | $0 local CLI | **Adapt its principles** | Official binary is well-maintained and worth revisiting for complex visual diffs; for a solo maintainer, `scripts/project-changes.mjs` covers risk classification, critical paths, and verification hints in <100ms with 0 deps. |
| **PDD Kit (`githubnext/pdd-kit`)** | Active, **MIT**, 38 stars (pushed 2026-12-18) | Executable tests/checks mapped in [`docs/knowledge/invariants-and-evidence.md`](../knowledge/invariants-and-evidence.md) | $0 local / CI | **Adapt its principles** | Formal verification (Verus/Rust) doesn't fit Callsign's TS/JS + 6-language runtime stack; Callsign relies on 723 Vitest tests, AJV schema conformance, compat tests, and `scripts/check-*.mjs`. |
| **Evergreen (`githubnext/evergreen`)** | Unarchived, **MIT**, 14 stars (pushed 2026-07-25) | Opt-in policy documented in [`security-and-governance.md`](security-and-governance.md) | Requires `gh-aw` + engine secret | **Defer** | Blocked on `gh-aw` live pilot & maintainer approval for write-capable PR automation. |
| **WikiKB (`githubnext/wikikb`)** | Unarchived, **`NOASSERTION` license**, 30 stars (pushed 2026-10-13), **no releases** | Single-source-of-truth index at [`docs/knowledge/README.md`](../knowledge/README.md) | Local CPU SOMA runtime (no LLM required for search) | **Defer** | Splitting docs into a separate GitHub Wiki introduces drift risk; unclear license (`NOASSERTION`) and no published releases. |
| **Central Agentic Ops (`githubnext/gh-cao`)** | Active, **MIT**, 32 stars (pushed 2026-12-18) | Not installed | Multi-repo control plane | **Defer** | Overkill for a single monorepo with 1 compiled `gh-aw` pilot workflow. |
| **Crane (`githubnext/crane`)** | Unarchived, **no license**, 10 stars (pushed 2026-06-08) | Not installed | Requires `gh-aw` + engine secret | **Reject** (for now) | No license for safe adoption, and Callsign has no active cross-language/framework migration underway. |
| **Goal (`githubnext/goal`)** | **ARCHIVED**, **no license**, 10 stars (last pushed 2026-07-07) | Issue template `.github/ISSUE_TEMPLATE/goal.yml` adopted | $0 native GitHub issue form | **Reject (repo)** / **Adopt (template pattern)** | Official repo is archived with no license; structured Goal issue forms provide immediate cross-agent value with zero dependencies. |
| **Autoloop (`githubnext/autoloop`)** | **ARCHIVED**, **no license**, 84 stars (last pushed 2026-07-17) | Not installed | — | **Reject** | Corrected from Phase 1 ("Defer"): GitHub API confirms the repository is archived with no license. |
| **Agent Functions** | Research post (`githubnext.com/posts/agent-functions/`) | Portable procedure index at [`docs/knowledge/agent-procedures.md`](../knowledge/agent-procedures.md) | $0 | **Adapt its principles** | Maps cleanly onto existing `.claude/skills/` + npm scripts without custom orchestration. |
| **Knowledge Compressor** | Research post (`githubnext.com/posts/knowledge-compressor/`) | Not used | Metered inference | **Defer** | `AGENTS.md` is already 32 lines; do not apply lossy compression to authoritative invariants or specs. |

## Additional Catalog Reevaluation

| Project / Concept | Verified Status | Decision | Rationale |
| :--- | :--- | :--- | :--- |
| **TestPilot (`githubnext/testpilot`)** | **ARCHIVED**, MIT, 561 stars (last pushed 2025-02-03) | **Reject** | Archived; superseded by modern coding agents + Vitest + `benchmark/compat/`. |
| **Discovery Agent (`githubnext/discovery-agent`)** | **404 Not Found** | **Reject** | Repository does not exist; Callsign already has `pnpm verify` / `callsign setup` / `doctor`. |
| **Continuous AI / Code Atlas / Canary / Integrity Filtering** | Design & security principles | **Adapt principles** | Reflected in deterministic-first checks, `gh-aw` built-in threat detection, SHA pinning, and manual opt-in gates. |
| **Repo Mind / SpecLang / Learning Sandbox / Enclaves / Sparkle Pills / Incremental CodeQL / Flat Data** | Research / out of scope | **Defer / Reject** | Unchanged from Phase 1; none solve an active bottleneck for a solo-maintained single monorepo. |
