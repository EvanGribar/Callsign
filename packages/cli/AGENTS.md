# @callsign-dev/cli

Static-analysis CLI that discovers, assigns, registers, checks, and retires persistent Callsign error codes.

## Rules
- **Sync `agents-snippet.ts`:** `packages/cli/src/agents-snippet.ts` (`AGENTS_SNIPPET`) must match the `callsign:agents-snippet` block in `docs/agents.md` and `skills/callsign-setup/references/manual-setup.md`.
- **Skill & CLI surface compatibility:** Do not rename or remove CLI commands/flags referenced by `skills/` without updating the skills and running `node scripts/skill-compat.mjs`.
- **Determinism:** Same repo input must produce identical error codes and registry output.
- **Benchmark impact:** If a CLI change moves scripted maintenance numbers, update with `pnpm bench:maintenance --write` and note why.

## Verification
- `pnpm --filter @callsign-dev/cli build`
- `pnpm --filter @callsign-dev/cli typecheck`
- `pnpm test`
- `pnpm bench:maintenance:check`
- `pnpm skills:check` (after CLI surface or snippet changes)
