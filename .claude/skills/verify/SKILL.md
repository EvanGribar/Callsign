---
name: verify
description: Run Callsign's verification suite before finishing a task or opening a PR. Selects the checks matching the files changed.
---

Run the relevant verification checks for the current changes in Callsign:

1. Check what changed with `git status --short` and `git diff --name-only`.
2. Always run core checks when `packages/` changed:
   - `pnpm typecheck`
   - `pnpm test`
3. Run targeted checks based on touched paths:
   - `packages/runtime/**` → `pnpm bench:runtime:check`
   - `packages/cli/**` → `pnpm bench:maintenance:check`
   - `skills/**`, `plugins/**`, `docs/agents.md`, or `packages/cli/src/agents-snippet.ts` → `pnpm skills:check` (run `pnpm skills:sync` first if skills drifted)
   - `.github/workflows/**` or `action.yml` → `node scripts/check-workflows.mjs`
   - `runtimes/<lang>/**` → run that language's test command from `runtimes/CLAUDE.md`
4. Summarize each command's pass/fail status and any failures clearly. Do not claim verification passed for checks that were not run.
