## Problem
<!-- What issue does this fix or enable? Link the existing GitHub issue (e.g. Fixes #123). -->

## Acceptance criteria
- [ ] <!-- Concrete, observable behavior that must hold -->

## Risk classification
- [ ] **Low** — docs, examples, comments, or isolated test-only changes
- [ ] **Routine** — scoped bug fix or non-breaking feature outside critical paths
- [ ] **Critical (extra review required)** — touches security boundaries (`boundary.ts`, `action/`, `.github/workflows/`), registry integrity/schema (`registry.ts`, `spec/schemas/`, `compat/`), identity generation (`ids.ts`, `generate.ts`), or release infrastructure (`release.yml`, `release-please.yml`, `scripts/pack-release.mjs`, `scripts/pinned-release.mjs`)

## Verification evidence
<!-- Paste exact commands run and pass/fail results. Note anything not run (e.g. cross-OS, Next.js matrix, or native-runtime CI). -->
- [ ] `pnpm verify` (fast local gate)
- [ ] `pnpm verify:full` (when touching runtime, CLI lifecycle, or multi-package behavior)

## Compatibility impact
- [ ] None (no breaking changes to CLI surface, JSON schemas, registry/manifest format, or runtime exports)
- [ ] Breaking / behavioral change — explain impact and migration:
