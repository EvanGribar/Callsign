# Callsign

[![CI](https://github.com/EvanGribar/Callsign/actions/workflows/ci.yml/badge.svg)](https://github.com/EvanGribar/Callsign/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Callsign automates the lifecycle of software error codes. Persistent by design. Built for humans
and agents.**

When something breaks in an app, the person who sees it gets a short code like `APP-8F29C2A1`.
Anyone on the team, or a coding agent, can turn that code into the exact place in the code where
the failure happened. Callsign creates those codes, keeps track of them, and keeps them correct as
the software changes, so nobody has to maintain them by hand.

It works on JavaScript and TypeScript projects. Everything runs on your own machine and lives in
your own repository: no account, hosted service or AI model is involved.

> **Status:** v0.1, not released yet. Callsign is distributed through GitHub Releases and coding
> agent plugins, not the npm registry. See [Install](docs/install.md).

## Why it matters

Picture a customer trying to pay for an order.

**Without Callsign**, they see this:

```text
Something went wrong. Please try again later.
```

They contact support. Support forwards a screenshot to engineering. An engineer searches the logs
for the message, finds several errors that look alike, and then searches the code. The wording was
changed last month and the file was moved, so the search finds nothing. An hour later someone finds
the right line.

**With Callsign**, they see this:

```text
Something went wrong. Please try again later.
Error code: APP-8F29C2A1 (incident 01M98Y1JXQXC2Y72EZ8C)
```

Support pastes the code into the ticket. An engineer, or a coding agent, runs one command:

```text
$ callsign inspect APP-8F29C2A1

Error: APP-8F29C2A1

Status:   active
File:     src/payments/checkout.ts:84
Function: processPayment
Type:     Error
Message:  Payment processing failed
```

The code points to one place, and it keeps pointing there after the file is renamed, the function
is moved or the message is reworded. The incident id finds this exact occurrence in the logs. With
Callsign's response helpers, the customer never sees the internal message or any other detail of
how the app is built.

## What "the lifecycle of error codes" means

Plenty of teams already use error codes. The hard part is keeping them right over months of changes:
new errors ship without a code, someone copies a code into a second place, a code gets reused for
something different, and old codes are never cleaned up. Callsign takes care of every step:

| Over the life of an error | What Callsign does |
|---|---|
| A developer adds a new error | Gives it a new, unique code and records it |
| The code around it changes (files renamed, functions moved, messages reworded) | Keeps the same code |
| Someone copies a code into a second place | Flags the duplicate instead of guessing which one is right |
| The error is deleted | Marks its code as retired, and never hands that code out again |
| A team works on the code together | Checks on every change (in CI) that no error is missing a code |
| A version ships | Writes a snapshot of every code and where it lived in that release |

Every step is deterministic: Callsign reads the structure of the code rather than guessing, so the
same project always gives the same result.

## Built for humans and agents

The same code serves everyone who has to deal with a failure:

- **Customers and support** get a short, safe reference to quote, instead of "something went
  wrong".
- **Developers** go straight from a code to the line, in one command.
- **Coding agents** (Claude Code, Codex and others) get the same answer as structured JSON, plus a
  skill that teaches them to look codes up, keep them intact while editing, and register new errors
  before they finish a task.

Callsign does not depend on agents, and it does not diagnose why something failed. It tells you
precisely *where* a known failure comes from, which is where every investigation starts.

## Get started

The easiest way is to let a coding agent do it. Install the Callsign plugin, then ask:

> Set up Callsign and maintain error codes throughout this project.

| Agent | Install |
|---|---|
| Claude Code | `/plugin marketplace add EvanGribar/Callsign`, then `/plugin install callsign@callsign` |
| Codex | `codex plugin marketplace add EvanGribar/Callsign`, then `codex plugin add callsign@callsign` |
| Other agents ([skills.sh](https://skills.sh)) | `npx skills add EvanGribar/Callsign` |

To set it up yourself, install both packages from a GitHub release (Callsign is not on the npm
registry), then run four commands:

```bash
npm install https://github.com/EvanGribar/Callsign/releases/download/v0.1.0/callsign-runtime-0.1.0.tgz
npm install --save-dev https://github.com/EvanGribar/Callsign/releases/download/v0.1.0/callsign-cli-0.1.0.tgz

npx --no -- callsign init --namespace APP   # look at the project and report what it found
npx --no -- callsign generate --dry-run     # preview the changes
npx --no -- callsign generate               # add the codes and write the registry
npx --no -- callsign check                  # add this to CI
```

Then commit `callsign.config.json`, `.callsign/errors.json` and the source changes. The
[install guide](docs/install.md) covers pnpm, upgrades and why the commands use `npx --no`.

## How it works, in short

1. **Find.** Callsign reads your source files and finds the places that raise errors.
2. **Label.** `callsign generate` gives each unlabeled error a code, right next to it in the source,
   and records it in a small JSON file in your repository (the *registry*):

   ```ts
   // before
   throw new Error("Payment processing failed");
   // after
   throw identify(new Error("Payment processing failed"), "APP-8F29C2A1");
   ```

   `identify()` hands back the very same error, so the app behaves exactly as before. The code is
   attached to the error invisibly, ready to be shown to a user or written to a log.
3. **Guard.** `callsign check` runs in CI and fails when an error is missing a code, a code is
   duplicated, or the registry is out of date. It never changes files.
4. **Look up.** `callsign inspect <code>` tells you where that error lives today.

Because the code is written in the source next to the error it names, it moves with the code. Line
numbers, file names and messages can all change without breaking the link. [How Callsign
works](docs/how-it-works.md) explains this in depth.

## Documentation

Start with what you need. Each page begins with a plain summary and then goes into full detail.

| Page | Read it if you want to |
|---|---|
| [How Callsign works](docs/how-it-works.md) | Understand codes, the registry and the lifecycle, and the design choices behind them |
| [Install and upgrade](docs/install.md) | Set Callsign up with an agent or by hand, and keep it up to date |
| [Supported patterns](docs/supported-patterns.md) | Know exactly which errors Callsign finds, and the limits of static analysis |
| [CLI reference](docs/cli.md) | Look up every command, flag, exit code and `--json` field |
| [Configuration and registry](docs/configuration.md) | Configure Callsign and read the registry and release manifest formats |
| [Runtime and frameworks](docs/runtime.md) | Show codes to users, return them from APIs, and use them in Next.js |
| [Agents](docs/agents.md) | Use Callsign with Claude Code, Codex and other coding agents |
| [Development](docs/development.md) | Work on Callsign itself |

There is also a working [Next.js demo app](examples/nextjs-app) that shows the full story, from a
failed request to the exact line, with an automated test that proves it.

## What Callsign is not

- **Not a monitoring service.** There is no dashboard, account or data leaving your machine. Use
  it alongside the logging and error tracking you already have.
- **Not AI.** Codes are assigned by reading the code's structure, not by a model.
- **Not magic.** Callsign only labels errors it can prove are errors. It does not catch every
  possible failure and does not explain root causes. See [Supported
  patterns](docs/supported-patterns.md) for exactly what it covers today.

## License

[MIT](LICENSE)
