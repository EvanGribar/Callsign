# Callsign AI-Native SDLC: Security & Governance

Agentic infrastructure is a privileged supply-chain component. Callsign enforces deterministic guardrails first and requires explicit human authority for sensitive actions.

## Core Principles

1. **Least privilege by default**
   - Every GitHub Actions workflow declares top-level `permissions:` (default `contents: read`).
   - Third-party actions in `.github/workflows/*.yml` and `action.yml` must be pinned to a full 40-character commit SHA.
   - `scripts/check-workflows.mjs` enforces SHA pinning, `permissions:`, ban on `pull_request_target`, and ban on direct `${{ github.event.* }}` / `github.head_ref` interpolation inside `run:`.
2. **Untrusted input isolation (Integrity Filtering & Canary principles)**
   - Treat issue bodies, PR descriptions, comments, and external repository text as untrusted data, never executable instructions.
   - Never pass untrusted expressions straight into shell scripts (`run:`); use `env:` and treat values as opaque strings.
   - Before any future `gh-aw` agent performs write actions, apply an explicit label/authorization gate and integrity filtering.
3. **Zero autonomous privilege escalation**
   Agents must **never** autonomously:
   - Merge pull requests.
   - Publish packages or create GitHub releases.
   - Deploy production changes.
   - Modify repository permissions, secrets, or branch protections.
   - Disable security checks (`check-workflows.mjs`, CodeQL, `audit.yml`).
   - Weaken tests, remove assertions, or alter benchmark methodology to pass checks.
   - Introduce recurring paid services or billable infrastructure without explicit approval.
4. **Deterministic-first verification**
   - Mechanical checks (types, tests, schema conformance, workflow hardening, plugin/skill sync, change projections) run as deterministic scripts with zero AI or network calls.
   - AI reasoning is reserved for ambiguous tasks (triage, review commentary, failure investigation).
5. **Bounded execution & auditability**
   - Workflows require explicit `timeout-minutes:` and `concurrency:` cancellation rules.
   - Any future repair loop (Evergreen / Autoloop) must have a hard retry cap (max 2–3 attempts per PR/goal) and stop on repeated identical failures.

## Future Evergreen (PR Maintenance) Opt-In Policy

When/if an automated PR-gardening workflow is piloted via `gh-aw`:
- **Opt-in only:** Trigger exclusively when a maintainer applies an explicit label (e.g., `evergreen`). Never run across all open PRs or fork PRs automatically.
- **Forbidden paths:** Refuse autonomous edits under `.github/workflows/`, `action/`, `packages/cli/src/boundary.ts`, `packages/cli/src/registry.ts`, `packages/cli/src/ids.ts`, `packages/cli/src/generate.ts`, `spec/schemas/`, `compat/`, `scripts/pack-release.mjs`, or `scripts/pinned-release.mjs`.
- **Loop guard:** Abort after 2 consecutive failed repair attempts and remove the opt-in label with a concise diagnostic comment.
- **Human merge authority:** Never enable auto-merge for agent-modified PRs touching critical paths.

## Removal & Rollback Procedures

- **Issue templates:** Delete `.github/ISSUE_TEMPLATE/` to revert to plain blank issues.
- **Change projection script:** Remove `scripts/project-changes.mjs`, `scripts/test/project-changes.test.mjs`, and the `project:changes` script entry in `package.json`.
- **Knowledge & SDLC docs:** Remove `docs/ai-sdlc/` and `docs/knowledge/` without affecting CLI, runtime, plugins, or CI behavior.
- **Local Claude hooks:** Remove the `hooks` entry from `.claude/settings.json` if undesired.
