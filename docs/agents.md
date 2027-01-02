# Using Callsign with coding agents

**In short:** Callsign is built to be run by coding agents such as Claude Code and Codex, not by
hand. Install the plugin (or skill) once, ask your agent to set Callsign up, and from then on the
agent uses it on its own: it looks up error codes from bug reports, keeps codes correct while it
edits, and checks everything before it says a task is done. You never need to learn the commands.

## Why agents and Callsign fit together

Keeping error codes correct is the kind of chore people forget and agents do reliably: after every
change, make sure each new error has a code, no code was copied, and the list of codes matches the
source. Callsign turns that chore into two commands with clear yes-or-no answers, so an agent can
do it on every task without being reminded.

In the other direction, Callsign gives an agent a head start when something breaks. Instead of
searching logs and guessing from an error message, which may have been reworded since, the agent
runs one command and gets the exact file, function and line where the error was raised.

## Set it up in three steps

**1. Install the plugin for your agent.**

| Agent | Install |
|---|---|
| Claude Code | `/plugin marketplace add EvanGribar/Callsign`, then `/plugin install callsign@callsign` |
| Codex | `codex plugin marketplace add EvanGribar/Callsign`, then `codex plugin add callsign@callsign` (or install it from the Plugins Directory) |
| Other agents ([skills.sh](https://skills.sh)) | `npx skills add EvanGribar/Callsign` |

**2. Ask your agent to set Callsign up.**

> Set up Callsign and maintain error codes throughout this project.

The agent installs Callsign from its latest GitHub release, gives every error a code, adds a check
to your CI, and adds a short "Error codes" section to your project's `AGENTS.md` (or `CLAUDE.md`)
so that every agent working in the repository follows the same rules.

**3. Review and commit what it did.** That's it. From here on, the agent uses Callsign whenever it
is relevant.

## When your agent uses Callsign

You do not have to ask. The plugin teaches the agent to reach for Callsign at four moments:

| When | What the agent does | Why it helps you |
|---|---|---|
| **It sees an error code** in a bug report, log, error page, API response or test failure | Runs `callsign inspect <code>` and starts from the exact file and line | It skips the search and goes straight to the right place, even after the code has been moved or reworded |
| **It adds or changes code that raises errors** | Writes plain errors, keeps existing codes in place, never copies a code | Each code keeps pointing to exactly one place |
| **It is about to finish a task** that changed code | Runs `callsign check`, and `callsign generate` if new errors need codes | New errors ship with a code, and the registry stays in step with the code |
| **CI reports `callsign check` failed** | Reads the issues and applies the matching fix | A red build gets fixed correctly, not worked around |

Things you might say that lead the agent to Callsign:

> A customer reported error APP-8F29C2A1 when checking out. Find out why and fix it.

> Add input validation to the orders API.

> CI is failing on the callsign check. Fix it.

> What does error code APP-1C0FFEE2 mean?

## Add Callsign to your agent instructions

The plugin only helps agents that have it installed. Teammates, CI bots and other tools may use a
different agent. To make every agent follow the rules, add this block to the `AGENTS.md` (or
`CLAUDE.md`) file at the root of your project. The setup skill does this for you; copy it by hand
if you set Callsign up yourself. If you use pnpm, replace `npx --no -- callsign` with
`pnpm exec callsign` (or `node .callsign/cli/callsign.js` in non-JavaScript repositories using
`.callsign/cli/`).

<!-- callsign:agents-snippet:start -->
```markdown
## Error codes (Callsign)

This project gives every error a permanent code like `APP-8F29C2A1`, using Callsign. The codes
let anyone go from a bug report or log line straight to the code that failed, so keep them correct.

- **Given an error code?** Run `npx --no -- callsign context <code> --json` first (or
  `npx --no -- callsign inspect <code> --json` on CLI 0.5.0 or older) and start from the file and
  line it reports. To match the error against a log line or report, use `message`; when `message`
  is `null` (the text is built at run time), use `messagePattern` instead, for example
  `Order ${…} not found`, where each `${…}` varies. A null `message` does not mean the error has
  no message, and `messagePattern` is read from the source, never from the registry.
- **Adding an error?** Raise or throw a plain error in the project's language (or a custom error
  class). Never copy, edit or invent a Callsign error code or wrapper call: Callsign assigns codes.
- **Moving, renaming or rewording code?** Fine. Keep the existing Callsign wrapper or annotation;
  the code moves with it.
- **Before finishing a task that changed source code:** run `npx --no -- callsign check --json --compact`.
  If it fails, run `npx --no -- callsign generate --json`, then check again, and commit
  `.callsign/errors.json` with the source changes.
- Codes printed by `generate --dry-run` are provisional previews: a real run mints different ones.
  Only quote or document codes from the real `generate` or from `check`/`inspect`.
- Use the project's own CLI (`npx --no -- callsign`), never a bare `npx callsign`.
```
<!-- callsign:agents-snippet:end -->

## The two skills

The plugin contains two skills. Agents load a skill automatically when its description matches the
task, so each description names the situations it covers.

| Skill | The agent uses it when | What it teaches |
|---|---|---|
| [`callsign-setup`](../skills/callsign-setup/SKILL.md) | You ask to set up or upgrade Callsign, or to add error codes to a JavaScript, TypeScript, Python, Go, Java, Kotlin, C#, PHP, or Ruby project (or comment annotations in other languages) | Install Callsign from the pinned GitHub release (with the project's package manager or into `.callsign/cli/`), wire or report the language runtime, run `setup` (or `init` and `generate`), add `check` to CI, add the agent instructions above, and report back |
| [`callsign`](../skills/callsign/SKILL.md) | The project has `callsign.config.json` and the agent sees an error code, edits code that raises errors, is finishing a task, or sees `callsign check` fail | Look codes up first, keep codes correct while editing, run `check` (and `generate`) before finishing, fix each kind of `check` failure correctly, and run `doctor` to diagnose the setup |

One plugin, in [`plugins/callsign`](../plugins/callsign), serves both Claude Code and Codex. The
skills are also published on their own through skills.sh. Both are read from this repository's
default branch.

## Investigate an error and summarize a pull request

Run `callsign context <code> --json` in the checkout, or use
`callsign context --event event.json --json` with a saved telemetry event (Sentry, OpenTelemetry,
PostHog or Pino). The
[context command](cli.md#context) reads the location, source excerpt, recent Git
history and available release information locally. Event input adds a summary.
Keep the output private if it contains sensitive source or event data.

Use `callsign diff origin/main --markdown` to prepare a PR comment. For a GitHub
Actions pull request job with Callsign installed and the base branch fetched,
append the [registry diff](cli.md#diff) to the job summary.

```yaml
- env:
    BASE_REF: ${{ github.base_ref }}
  run: npx --no -- callsign diff "origin/$BASE_REF" --markdown >> "$GITHUB_STEP_SUMMARY"
```

## For developers: the details agents rely on

Everything below is what the skills tell agents to do, so you can check their work or wire
Callsign into your own tools.

### Running the CLI

Agents run the project's locally installed CLI: `npx --no -- callsign <command>` with npm,
`pnpm exec callsign <command>` with pnpm, `yarn callsign` with yarn, `bun run callsign` with bun,
and `node .callsign/cli/callsign.js <command>` in non-JavaScript repositories installed into
`.callsign/cli/`. They never run a bare `npx callsign`: an unrelated package named `callsign` exists on the npm
registry, and npx would download it if the local install were missing.

### The JSON contract

Every command accepts `--json` and prints one JSON object. The full field list for each command is
in the [CLI reference](cli.md#json-output). The parts automation depends on:

- `ok` always matches the exit code (`0` is `true`).
- Exit code `1` means Callsign ran and found a problem (a failed check, an unknown code). Exit code
  `2` means it could not run at all, for example because of a broken config. Agents report a `2`
  rather than retrying.
- `inspect` returns `status` (`active` or `retired`), `source` (`file`, `line`, `column`,
  `symbol`), `kind`, `message` and `sourceVerified`.
- `context` (CLI 0.6.0 or newer) combines `inspect` with surrounding source and related context in one call
  (`callsign context <code> --json`, or `callsign context --event <file|-> --json`; OpenTelemetry,
  PostHog and Pino events need 0.7.0 or newer). CLI 0.7.0 or newer also accepts several codes
  (`callsign context <code1> <code2> --json` returns `{ count, results }`). See
  [context](cli.md#context).
- `check` returns `issues`, each with a `type` and a `fix` (`action`, `command`, `autoFixable`,
  `instructions`), and a top-level `autoFixable` that is `true` when `callsign generate` alone
  fixes everything. Add `--compact` (`callsign check --json --compact`) for single-line JSON with
  deduplicated top-level `fixes` (referenced by `issue.fixKey`) and no duplicate workspace issue
  lists; add `--max-issues <n>` to cap emitted issues with a `truncated` summary. See
  [fix hints](cli.md#fix-hints).
- `check --changed [base]` reports only issues in files changed since `base` (default `HEAD`), and
  says in `scope` what it checked. When git cannot answer it checks everything and gives a
  `fallbackReason`. See [checking only changed files](cli.md#checking-only-changed-files).
- `doctor` returns `checks` (each with an `id`, a `status` of `pass`, `warn`, `fail` or `skip`, and
  a `fix` shaped like a check fix hint) covering the config, packages, registry, CI, agent
  instructions and monitoring. `doctor --fix` applies only the `autoFixable` ones. See
  [doctor](cli.md#doctor).
- `generate` returns `assigned` (new codes), `ambiguous` (locations Callsign could not prove are
  errors) and `registry.changes`.

### The rules agents follow

1. Given a code, run `callsign context <code> --json` (on CLI 0.6.0 or newer) or `callsign inspect <code> --json`
   before anything else and open the reported file and line. The code says *where* a failure was
   raised, not *why*: investigate before fixing.
2. If the error came from an older release, or the code is `retired`, run
   `callsign inspect <code> --manifest <version> --json` to get the file and line in that release
   (see [errors from older releases](cli.md#errors-from-older-releases)), or use git history. If `sourceVerified` is `false`,
   the registry is stale: run `callsign check`.
3. Never remove, change or reuse an existing `identify(..., "CODE")`. Moving code and editing
   messages are fine: the code travels with the call.
4. Never copy an `identify(...)` call to a new place. Write a plain error (`throw new Error(...)`,
   a custom error class, a factory call or `Promise.reject(new Error(...))`) and let Callsign
   assign a new code. If `generate` reports an `ambiguous` location the agent added, it prefers a
   pattern Callsign can prove, or wraps it by hand.
5. Before finishing a task that changed source code, run `callsign check --json --compact`. If it fails,
   follow each issue's fix (`fixes[issue.fixKey]` under `--compact`, or `issue.fix` without it; when
   `autoFixable` is `true`, that is just `callsign generate --json`)
   and check again. Commit `.callsign/errors.json` with the source. If the project already had
   problems before the task, `callsign check --changed --json --compact` (or `--changed main` for a whole
   branch) separates the ones the task introduced; the agent fixes those and mentions the rest.
6. Never make a failing check pass by deleting the registry, editing codes by hand or removing the
   CI step.

### MCP server (optional, read-only)

If your agent or editor speaks the [Model Context Protocol](https://modelcontextprotocol.io),
`callsign mcp` gives it `callsign_inspect`, `callsign_context`, `callsign_check`,
`callsign_diff` and `callsign_list` as tools. They return the same JSON as the CLI, never write
files, and make no network or model calls. It is an addition to the skills, not a replacement: skills teach an agent
*when* to look a code up, the server makes the lookup a tool call. Use the project's own CLI so
the version matches the registry (replace `npx --no --` with your runner from
[Running the CLI](#running-the-cli)).

Claude Code (project-scoped, saved to `.mcp.json`):

```bash
claude mcp add --scope project callsign -- npx --no -- callsign mcp
```

Codex (`~/.codex/config.toml`):

```toml
[mcp_servers.callsign]
command = "npx"
args = ["--no", "--", "callsign", "mcp"]
```

Other MCP clients (Cursor, VS Code, Zed and similar) take the same command in their
`mcp.json` / `mcpServers` setting:

```json
{ "mcpServers": { "callsign": { "command": "npx", "args": ["--no", "--", "callsign", "mcp"] } } }
```

Set the project with `--cwd` when the editor does not start servers in the repository root:
`"args": ["--no", "--", "callsign", "--cwd", "/path/to/repo", "mcp"]`. Needs Callsign 0.8.0 or later.
See [`callsign mcp`](cli.md#mcp) for the tools and the guarantees.

### Without a plugin

Any agent that can run shell commands can use Callsign. The [agent instructions](#add-callsign-to-your-agent-instructions)
block above is enough on its own for everyday work. For more depth, point the agent at the
[`callsign` skill](../skills/callsign/SKILL.md): it is plain Markdown.

## What this does and doesn't claim

Callsign's agent support is about keeping codes correct, not about making agents faster. The skill
lets an agent look a code up in the registry, leave existing codes alone, give new errors a code and
fix a failing check. Those steps are deterministic and covered by tests.

We did **not** find evidence that a Callsign code makes an agent debug faster, more accurately or
with fewer tokens. Four small pilots (a 30-task suite, a harder 6-task suite, synthetic incidents and a real application;
40 runs in total) found no difference between groups: every run located the error and fixed it, with or without a
code. They show the harness works; they don't show an advantage for Callsign, and we don't claim
one. Larger multi-service codebases and log-only incidents are possible future research, not planned
work. See the [benchmark README](../benchmark/README.md) for the pilot results and limitations.

A second, deterministic benchmark needs no model. It replays a scripted development history (new,
copied, renamed, moved, reworded, removed and reverted errors, parallel branches, releases) and
compares Callsign with hand-written codes: see the [maintenance benchmark](../benchmark/maintenance/README.md)
for the results, including where Callsign does worse.

A third runs Callsign on pinned releases of Next.js, Express, Hono, Fastify and Zod, checks that
the instrumented code is exactly the original plus error codes, and runs each project's own test
suite before and after: see the [real-world compatibility benchmark](../benchmark/compat/README.md).
