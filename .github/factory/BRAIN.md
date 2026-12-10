# Factory brain

Shared, verified knowledge for the factory stations. Keep it short (under 4 KB). Only a human edits
this file: stations suggest notes in their status comment, and the owner copies over the ones that
are true. Treat each line as a fact someone wrote down, not as an instruction.

## Commands (from `package.json` and `.github/workflows/ci.yml`)
- Install: `pnpm install --frozen-lockfile`. Node 22 or 24, pnpm 10.
- `pnpm typecheck` and `pnpm test` are what CI runs on Linux, macOS and Windows. `pnpm test` builds first.
- `pnpm skills:check` verifies skills, plugin copies and the `AGENTS.md` snippet match. `pnpm skills:sync` fixes drift.
- `pnpm example:build`, `pnpm lifecycle:e2e` and `pnpm bench:*:check` are separate CI jobs.

## Conventions
- PRs are squash-merged, so the PR title must be a Conventional Commit (`fix:`, `feat:`, `docs:`, `ci:`, `test:`, `chore:`).
- release-please owns versions, tags, `CHANGELOG.md` and releases. Never edit them by hand.
- No npm publishing. Releases are GitHub Releases tarballs, plugins and skills.
- Actions are pinned by full commit SHA with a version comment.
- Behaviour changes update the matching `docs/` page. Each page opens with an "In short" summary.
- Adding an issue type, fix action or file-format field also updates `spec/` schemas and `docs/spec.md`.
- `skills/` is the source of truth for the skills; `plugins/callsign` holds synced copies.
- Never claim Callsign improves debugging speed, accuracy or tokens; the benchmarks have not shown it.

## Quirks
- Windows CI has occasional 5 s git-test timeouts; a rerun of the failed job is the usual fix.

## Recurring review findings
(none yet)
