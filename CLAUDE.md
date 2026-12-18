@AGENTS.md

## Claude Code notes
- Local permissions and `PostToolUse` checks live in `.claude/settings.json` (`scripts/claude-hooks/post-edit-check.mjs`).
- Maintainer subagents live in `.claude/agents/`; local workflow skills live in `.claude/skills/`.
