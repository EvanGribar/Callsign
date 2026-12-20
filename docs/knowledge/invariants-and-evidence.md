# Invariants and Verification Evidence

Adapted from Proof-Driven Development (PDD Kit) principles: every core correctness guarantee maps to **inspectable, deterministic verification evidence** rather than agent-generated assertions.

| Correctness Guarantee | Key Files | Verification Evidence (Deterministic) |
| :--- | :--- | :--- |
| **Stable error identifiers & no swaps** | `packages/cli/src/ids.ts`, `generate.ts` | `packages/cli/test/integrity.test.ts`, `packages/cli/test/compat.test.ts` |
| **Retired code reuse prevention** | `packages/cli/src/registry.ts`, `check.ts` | `packages/cli/test/integrity.test.ts`, `packages/cli/test/git-workflows.test.ts` |
| **Deterministic registry merge/conflict resolution** | `packages/cli/src/generate.ts`, `registry.ts` | `packages/cli/test/registry-merge.test.ts`, `packages/cli/test/git-workflows.test.ts` |
| **Failure annotation & schema conformance** | `spec/schemas/`, `spec/conformance/` | `packages/cli/test/failure-marks.test.ts` |
| **Security boundaries (path containment, hostile input, git safety)** | `packages/cli/src/boundary.ts`, `action/` | `packages/cli/test/security.test.ts`, `ci.yml` (`action` job) |
| **Zero-dependency runtime & bundle size budgets** | `packages/runtime/` | `node benchmark/runtime/run.mjs --check` (`pnpm bench:runtime:check`) |
| **Backward compatibility across releases** | `compat/`, `scripts/verify-upgrade.mjs` | `packages/cli/test/compat.test.ts`, `ci.yml` (`tarball-install` job) |
| **Maintenance benchmark stability (no AI/network)** | `benchmark/maintenance/` | `pnpm bench:maintenance:check` |
| **Agent docs, plugin manifests & skill compatibility** | `skills/`, `plugins/callsign/`, `docs/agents.md`, `packages/cli/src/agents-snippet.ts` | `pnpm skills:check` (`skill-compat.mjs`, `check-plugins.mjs`, `check-agent-docs.mjs`, `pinned-release.mjs`) |
| **Workflow supply-chain hardening** | `.github/workflows/*.yml`, `action.yml` | `node scripts/check-workflows.mjs` |
| **Native language runtime correctness** | `runtimes/*` | `ci.yml` (`languages` job: Python, Go, JVM, .NET, PHP, Ruby, Kotlin) |
| **Next.js error-page integration** | `packages/runtime/`, `scripts/verify-next-boundaries.mjs` | `ci.yml` (`next-error-pages` job: Next 14, 15, 16) |
