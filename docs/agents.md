# Agents

**In short:** coding agents such as Claude Code and Codex can set Callsign up, look codes up and
keep them correct while they edit, as long as they have the Callsign plugin or skills installed.
Every command also speaks JSON, so any agent or script can use it.

## Install

| Agent | Install |
|---|---|
| Claude Code | `/plugin marketplace add EvanGribar/Callsign`, then `/plugin install callsign@callsign` |
| Codex | `codex plugin marketplace add EvanGribar/Callsign`, then `codex plugin add callsign@callsign` (or install it from the Plugins Directory) |
| Other agents ([skills.sh](https://skills.sh)) | `npx skills add EvanGribar/Callsign` |

One plugin, in [`plugins/callsign`](../plugins/callsign), serves both Claude Code and Codex. The
skills are also published on their own through skills.sh. Both are read from this repository's
default branch.

## The two skills

| Skill | Used when | What it teaches |
|---|---|---|
| [`callsign-setup`](../skills/callsign-setup/SKILL.md) | You ask an agent to set up, configure or upgrade Callsign | Find the latest GitHub release, install both packages from it with the project's package manager, run `init` and `generate`, and add `check` to CI. Never install `@callsign/*` by name from npm. |
| [`callsign`](../skills/callsign/SKILL.md) | The agent is given an error code, or changes errors in a project that uses Callsign | Look the code up, investigate before fixing, keep existing codes intact while editing, register new errors and run `check` before finishing |

The `callsign` skill's core rules, which you can also give to any agent by hand:

1. Given a code, run `callsign inspect <code> --json` and open the reported file and line.
2. If the code is `retired`, find the release where it was seen and use its manifest or git
   history. If `sourceVerified` is `false`, the registry is stale: run `callsign check`.
3. Never remove, change or reuse an existing `identify(..., "CODE")`. Moving code and editing
   messages are fine: the code travels with the call.
4. Never copy an `identify(...)` call to a new place. Write a plain `throw new Error(...)` (or a
   custom error class, factory call or `Promise.reject(new Error(...))`) and let Callsign assign a
   new code. If `generate` reports an `ambiguous` location you added, prefer a pattern Callsign can
   prove, or wrap it by hand.
5. Before finishing, run `callsign generate --json` and `callsign check --json`, and commit the
   source changes and `.callsign/errors.json` together.

## Example prompts

> Set up Callsign and maintain error codes throughout this project.

> A customer reported error APP-8F29C2A1 when checking out. Investigate and fix it.

> Add input validation to the orders API and make sure the new errors are registered.

## Using the JSON output

Everything an agent needs is in the [CLI reference](cli.md): each command's `--json` fields, the
`check` issue types and the exit codes. Two details matter most for automation:

- `ok` in the output always matches the exit code (`0` is `true`).
- Exit code `2` means Callsign could not run at all (for example, a broken config). Report it
  rather than retrying.

## Does it help agents?

That is an open question, and the repository has the tools to measure it.
[`benchmark/`](../benchmark) is a reproducible benchmark: 30 seeded bugs in a small API, each
investigated from a production error report by an agent that gets a generic error, a conventional
error code, or a Callsign code with the CLI and skill. It measures location accuracy, fix rate,
time, tool calls and tokens.

An 8-run pilot found no difference between the groups: every run succeeded. It shows that the
harness works, but it is not evidence either way. The next planned benchmark is deterministic and
needs no model: it tests the maintenance work that Callsign automates (new, copied, renamed, edited
and removed errors, CI enforcement and release manifests). See the [benchmark
README](../benchmark/README.md) for the method and its limitations.
