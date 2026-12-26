---
name: review
description: Run a local multi-lens pre-PR review on the current Callsign branch using the code-reviewer and security-reviewer subagents.
---

Perform a local pre-PR review of the current changes:

1. Gather scope using `git status --short` and `git diff --stat`. If on a feature branch, also note `git diff --stat origin/nightly...HEAD`.
2. Delegate two focused, read-only passes in parallel:
   - `code-reviewer`: correctness, determinism, zero-dep runtime, dual ESM/CJS exports, skill/doc sync, and cross-platform safety.
   - `security-reviewer`: error-detail leakage, workflow SHA pinning/least privilege, and safe subprocess/filesystem/tar handling.
3. Deduplicate and adversarially verify any reported issue against the source before presenting it.
4. Present findings grouped by severity (`critical`, `high`, `medium`, `low`) with `file:line` references, plus any verification commands to run via `/verify`.
