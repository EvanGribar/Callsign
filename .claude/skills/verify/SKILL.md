---
name: verify
description: Run Callsign's verification suite before finishing a task or opening a PR. Selects the checks matching the files changed.
---

Run the relevant verification checks for the current changes in Callsign:

1. Check what changed with `git status --short` and `git diff --name-only`.
2. Default local gate: run `pnpm verify` (`typecheck`, `test`, `skills:check`, script unit tests, workflow security check).
3. For broader local changes (runtime, CLI lifecycle, release-prep, or multi-package edits), run `pnpm verify:full` (adds `bench:cli-scale:check`, `bench:maintenance:check`, runtime size/zero-dep check, `lifecycle:e2e`, and `demo:test`).
4. For `runtimes/<lang>/**`, also run that language's test command from `runtimes/AGENTS.md`.
5. Note clearly that local `verify` / `verify:full` do not replace cross-OS, Next.js version matrix, tarball-install, or native-runtime CI jobs. Do not claim checks passed unless they were run.
