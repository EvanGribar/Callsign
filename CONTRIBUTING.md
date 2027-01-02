# Contributing to Callsign

Thanks for helping. Callsign is deterministic infrastructure for the lifecycle of persistent error
codes, so changes are held to a high bar for correctness and reproducibility.

The source of truth for repository layout, commands and workflows is
[docs/development.md](docs/development.md). This page is the short version.

## Where to start

- Browse issues labeled [`good first issue`](https://github.com/EvanGribar/Callsign/labels/good%20first%20issue) or [`help wanted`](https://github.com/EvanGribar/Callsign/labels/help%20wanted).
- Comment on an issue to claim it, so nobody else starts the same work.
- Read [docs/development.md](docs/development.md) for setup, commands and checks, and
  [docs/architecture.md](docs/architecture.md) for how the repository is organized.
- Have an idea or a question? Start a [Discussion](https://github.com/EvanGribar/Callsign/discussions).

## Setup

You need Node.js `^22.18.0 || >=24.11.0` and pnpm 10.28.0.

```bash
pnpm install        # also configures the repository Git hooks (core.hooksPath -> .githooks)
pnpm verify         # typecheck, tests, skills/plugin checks, script tests, workflow security check
```

Run `pnpm verify:full` for changes that touch benchmarks, runtime size, lifecycle or the demo.
`pnpm project:changes --base origin/nightly` lists the checks your branch needs.

## Pull requests

- Branch from `nightly` and open the pull request against `nightly`. GitHub preselects `main`, so change
  the base branch. `main` is production and only takes promotions and releases
  ([Branches](RELEASING.md#branches)).
- Use a [Conventional Commits](https://www.conventionalcommits.org/) title, for example
  `fix(cli): keep codes through renames`. PRs are squash-merged and release-please builds the
  changelog from the titles.
- Keep changes focused and add tests. Error-code assignment, registry diffs and benchmarks must stay
  deterministic: no model or network calls.
- Edited `skills/`, `docs/agents.md` or the agents snippet? Run `pnpm skills:sync`.
- Do not skip the pre-commit hooks (`--no-verify`); fix the underlying error.
- Changes to security boundaries, registry integrity or schemas, identity generation, release
  infrastructure or workflows need extra review. [`.github/CODEOWNERS`](.github/CODEOWNERS) lists them.

## Issues

- Bugs: use the bug report template.
- Ideas: use the feature request template, or start a
  [Discussion](https://github.com/EvanGribar/Callsign/discussions) first.
- Security problems: do not open an issue; follow [SECURITY.md](SECURITY.md).

By participating you agree to the [Code of Conduct](CODE_OF_CONDUCT.md).
