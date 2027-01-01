# Callsign plugin

Callsign automates the lifecycle of software error codes across JavaScript, TypeScript, Python,
Go, Java, Kotlin, C#, PHP, and Ruby projects (plus comment annotations in many more languages).
Every error in the source gets a short, permanent code such as `APP-8F29C2A1`, and one command
turns that code back into the exact file and line where the error lives, even after files are
renamed or messages reworded.

This plugin teaches your coding agent when and why to use Callsign. It works in Claude Code and
Codex. Full documentation lives in the [Callsign repository](https://github.com/EvanGribar/Callsign).

## What's inside

Two skills, and nothing else: no hooks, no MCP servers, no commands and no bundled code.

| Skill | Your agent uses it to |
|---|---|
| `callsign-setup` | Install Callsign in a project, give every existing error a code, add the check to CI, and add an "Error codes" section to `AGENTS.md` or `CLAUDE.md` |
| `callsign` | Look up a code from a bug report or log, keep codes correct while editing, run the check before finishing a task, and fix a failing Callsign check in CI |

## Install

In Claude Code:

```text
/plugin marketplace add EvanGribar/Callsign
/plugin install callsign@callsign
```

You can also install it in one step with `/plugin install callsign --marketplace EvanGribar/Callsign`.

In Codex:

```bash
codex plugin marketplace add EvanGribar/Callsign
codex plugin add callsign@callsign
```

## Try it

After installing, ask your agent:

> Set up Callsign and maintain error codes throughout this project.

Later, paste an error code from a bug report and ask your agent to find out why it happened.

## What it runs and where data goes

The skills are instructions only. When you ask your agent to set Callsign up, the agent may:

- install `@callsign-dev/cli` (and the runtime library for your project's language, such as
  `@callsign-dev/runtime`, the Python wheel, or the Go module) from one pinned release on
  `github.com/EvanGribar/Callsign/releases` (verified by SHA-256; `@callsign-dev/cli` and
  `@callsign-dev/runtime` are also published to npm via OIDC Trusted Publishing with provenance). The
  release and its SHA-256 hashes are written in the skill, so the agent does not look up the newest
  version unless you ask for it;
- run the locally installed `callsign` command (`setup`, `init`, `generate`, `check`, `inspect`,
  `context`) in your project, which edits source files to add codes and writes
  `callsign.config.json` and `.callsign/errors.json`;
- edit `AGENTS.md` or `CLAUDE.md` and your CI workflow, as you asked.

Callsign itself runs entirely on your machine. It has no account, no telemetry, no hosted service
and no AI model, and it sends no data anywhere.

## License

MIT. See [LICENSE](https://github.com/EvanGribar/Callsign/blob/main/LICENSE).
