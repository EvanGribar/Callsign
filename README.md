# Callsign

[![CI](https://github.com/EvanGribar/Callsign/actions/workflows/ci.yml/badge.svg)](https://github.com/EvanGribar/Callsign/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/release/EvanGribar/Callsign)](https://github.com/EvanGribar/Callsign/releases/latest)

**Callsign automates the lifecycle of software error codes. Persistent by design. Built for humans
and agents.**

[Benchmark results, methodology and raw data](BENCHMARKS.md)

When something breaks in an app, the person who sees it gets a short code like `APP-8F29C2A1`.
Anyone on the team, or a coding agent, can turn that code into the exact place in the code where
the failure happened. Callsign creates those codes, keeps track of them, and keeps them correct as
the software changes, so nobody has to maintain them by hand.

**You don't run Callsign yourself. Your coding agent does.** Install the plugin once, ask your
agent to set it up, and from then on Claude Code, Codex or any other coding agent uses Callsign on
its own while it works.

It works on JavaScript and TypeScript, finds and codes errors in Python, Go, Java, Kotlin, C#, PHP
and Ruby, and lets you mark failures with a comment in 45 more languages (see
[Languages](docs/languages.md)). Everything runs on your own machine and lives in
your own repository: no account, hosted service or AI model is involved.

> **Status:** in active use. From 1.0 on, codes, files, commands and APIs follow a tested
> [stability promise](docs/compatibility.md). Callsign is distributed through
> [GitHub Releases](https://github.com/EvanGribar/Callsign/releases/latest) and coding agent plugins,
> not the npm registry. See [Install](docs/install.md).

## Get started with your coding agent

**1. Install the plugin.**

| Agent | Install |
|---|---|
| Claude Code | `/plugin marketplace add EvanGribar/Callsign`, then `/plugin install callsign@callsign` |
| Codex | `codex plugin marketplace add EvanGribar/Callsign`, then `codex plugin add callsign@callsign` |
| Other agents ([skills.sh](https://skills.sh)) | `npx skills add EvanGribar/Callsign` |

**2. Ask your agent:**

> Set up Callsign and maintain error codes throughout this project.

It installs Callsign, gives every error in your project a code, adds a check to your CI, and adds a
short "Error codes" section to your `AGENTS.md` (or `CLAUDE.md`) so every agent in the repository
follows the same rules.

**3. Keep working as usual.** You don't need to learn any commands. Your agent reaches for Callsign
at four moments:

| When your agent... | It... | So that... |
|---|---|---|
| sees an error code in a bug report, log or error page | looks the code up and goes straight to the file and line | it works from the place the registry records for that code |
| adds or changes code that can fail | writes plain errors and leaves existing codes alone | every code keeps pointing to exactly one place |
| is about to finish a task | checks the codes and gives new errors their own | nothing ships without a code |
| sees the Callsign check fail in CI | reads what is wrong and fixes it properly | a red build is fixed, not worked around |

[Using Callsign with coding agents](docs/agents.md) explains each of these, and has the block to
paste into `AGENTS.md` if you set Callsign up by hand.

## Why it matters

Picture a customer trying to pay for an order.

**Without Callsign**, they see this:

```text
Something went wrong. Please try again later.
```

They contact support. Support forwards a screenshot to engineering. An engineer searches the logs
for the message, finds several errors that look alike, and then searches the code. The wording was
changed last month and the file was moved, so the search finds nothing, and the team has to work out which line it was.

**With Callsign**, they see this:

```text
Something went wrong. Please try again later.
Error code: APP-8F29C2A1 (incident 01M98Y1JXQXC2Y72EZ8C)
```

Support pastes the code into the ticket. You hand the ticket to your coding agent, and its first
step is one command:

```text
$ callsign inspect APP-8F29C2A1

Error: APP-8F29C2A1

Status:   active
File:     src/payments/checkout.ts:84
Function: processPayment
Type:     Error
Message:  Payment processing failed
```

The agent opens that line and goes from there. The code points to one place, and
it keeps pointing there after the file is renamed, the function is moved or the message is
reworded. The incident id finds this exact occurrence in the logs. With Callsign's response
helpers, the customer never sees the internal message or any other detail of how the app is built.

## What "the lifecycle of error codes" means

Plenty of teams already use error codes. The hard part is keeping them right over months of changes:
new errors ship without a code, someone copies a code into a second place, a code gets reused for
something different, and old codes are never cleaned up. Callsign takes care of every step:

| Over the life of an error | What Callsign does |
|---|---|
| A developer adds a new error | Gives it a new, unique code and records it |
| The code around it changes (files renamed, functions moved, messages reworded) | Keeps the same code |
| Someone copies a code into a second place | Keeps the code on the original and gives the copy its own, or flags it when it can't tell which is which |
| The error is deleted | Marks its code as retired, and never hands that code out again |
| A team works on the code together | Checks on every change (in CI) that no error is missing a code |
| A version ships | Writes a snapshot of every code and where it lived in that release, so errors from old versions still lead to the right line |

Every step is deterministic: Callsign reads the structure of the code rather than guessing, so the
same project always gives the same result.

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
5. **Review.** `callsign diff` shows which codes were added, retired, moved or changed between two
   releases or branches, as text, JSON, or Markdown for a pull request.

Because the code is written in the source next to the error it names, it moves with the code. Line
numbers, file names and messages can all change without breaking the link. [How Callsign
works](docs/how-it-works.md) explains this in depth.

## Running it yourself

Callsign does not need an agent: every command works the same for a person, a script or CI. Every
release has a one-command installer (`callsign-install.mjs`) that works in JavaScript/TypeScript
projects as well as Python and Go repositories without `package.json`: see
[Install](docs/install.md#option-2-one-command) and [Languages](docs/languages.md). To set up a
JS/TS project by hand, install both packages from a GitHub release (Callsign is not on the npm
registry), then run four commands:

```bash
npm install https://github.com/EvanGribar/Callsign/releases/download/v1.0.2/callsign-runtime-1.0.2.tgz
npm install --save-dev https://github.com/EvanGribar/Callsign/releases/download/v1.0.2/callsign-cli-1.0.2.tgz

npx --no -- callsign init --namespace APP   # look at the project and report what it found
npx --no -- callsign generate --dry-run     # preview the changes
npx --no -- callsign generate               # add the codes and write the registry
npx --no -- callsign check                  # add this to CI
```

On GitHub, the [Callsign Action](docs/github-action.md) does the CI part (and shows code changes on pull requests) in one step.

Then commit `callsign.config.json`, `.callsign/errors.json` and the source changes. If anyone on
the team uses a coding agent, also paste the [agent instructions
block](docs/agents.md#add-callsign-to-your-agent-instructions) into your `AGENTS.md`. The
[install guide](docs/install.md) covers pnpm, upgrades and why the commands use `npx --no`.
Run `npx --no -- callsign doctor` at any time to check the whole setup (packages, registry, CI,
agent instructions, monitoring) and see how to fix anything that is missing.

## Documentation

Start with what you need. Each page begins with a plain summary and then goes into full detail.

| Page | Read it if you want to |
|---|---|
| [Agents](docs/agents.md) | Know when and why your coding agent uses Callsign, and add it to `AGENTS.md` |
| [How Callsign works](docs/how-it-works.md) | Understand codes, the registry and the lifecycle, and the design choices behind them |
| [Install and upgrade](docs/install.md) | Set Callsign up with an agent or by hand, and keep it up to date |
| [Supported patterns](docs/supported-patterns.md) | Know exactly which errors Callsign finds, and the limits of static analysis |
| [CLI reference](docs/cli.md) | Look up every command, flag, exit code and `--json` field |
| [Configuration and registry](docs/configuration.md) | Configure Callsign and read the registry and release manifest formats |
| [Runtime and frameworks](docs/runtime.md) | Show codes to users, return them from APIs, and use them in Next.js |
| [Compatibility and stability](docs/compatibility.md) | Know what will not break within 1.x, and how that is tested |
| [Monorepos](docs/monorepos.md) | Give each app or package its own codes, and run everything from the repository root |
| [Security](docs/security.md) | See what Callsign touches, verify a release, and report a vulnerability |
| [Development](docs/development.md) | Work on Callsign itself |

There is also a working [Next.js demo app](examples/nextjs-app) that shows the full story, from a
failed request to the exact line, with an automated test that proves it. The
[lifecycle reference app](examples/lifecycle) goes further: one test runs setup, the CI check, a release
manifest, a deploy, a production error and a fixed release, end to end. And the
[public demo](examples/public-demo/README.md) plays the story in one command (`pnpm demo`): a shopper
hits an error, an agent resolves its code and fixes it, and the same code still resolves after the
file is moved, the function renamed and the message reworded.

## What Callsign is for, and what it is not

Callsign owns the lifecycle of application error codes, not the lifecycle of errors. Its goal is
to make codes easy to put in place, show to users, look up, and keep correct, so that a
user-reported error is easier for a developer or a coding agent to investigate. It does that for
the failures a person can actually report: the ones that reach a user.

- **Not a debugging platform.** It does not find root causes, fix bugs on its own or replace your
  debugger. A code says where a failure comes from, not why it happened. Whether codes make
  debugging faster has been tested three times and not shown; Callsign makes no such claim
  ([the results are kept](benchmark/README.md)).
- **Not a monitoring service.** There is no dashboard, account or data leaving your machine. It
  works alongside the tools you already use. Sentry is the main integration; Callsign does not
  compete with it.
- **Not AI.** Codes are assigned by reading the code's structure, not by a model.
- **Not magic.** Callsign only labels errors it can prove are errors, and failures you or your
  agent mark. It does not give a code to every error message: validation messages and normal
  business outcomes are not failures. See [Supported patterns](docs/supported-patterns.md) and
  [Failure annotations](docs/failure-annotations.md).

[Commerce reference run](examples/commerce-reference/README.md): one failure a shopper sees on a real
Next.js storefront gets a stable code, shows it with a per-occurrence reference (checked in a browser
against a stubbed store), resolves to its source, and keeps its code through a move, a rename and a
reworded message. Showing the code is still done by an agent or a person, and Callsign does not yet verify it.

## Contributing

Contributions are welcome. Start with a [`good first issue`](https://github.com/EvanGribar/Callsign/labels/good%20first%20issue) or [`help wanted`](https://github.com/EvanGribar/Callsign/labels/help%20wanted) issue and comment to claim it. [CONTRIBUTING.md](CONTRIBUTING.md) covers setup, the checks to run and pull request rules; use [Discussions](https://github.com/EvanGribar/Callsign/discussions) for ideas and questions.

## License

[MIT](LICENSE)
