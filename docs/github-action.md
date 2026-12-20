# GitHub Action

**In short:** on GitHub, add one step to your workflow and Callsign checks every pull request. It
fails the build when an error has no code, and shows which codes a pull request adds, retires,
moves or changes. You do not install anything in your project for this.

```yaml
name: Callsign
on: [pull_request]

permissions:
  contents: read

jobs:
  callsign:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0   # lets the action compare with the base branch
      - uses: actions/setup-node@v4
        with:
          node-version: 24
      - uses: EvanGribar/Callsign@v0.6.0
```

The tag you write after `@` is the Callsign release that runs. `@v0.6.0` runs CLI 0.6.0, always.
Needs Node.js 22.12 or newer on the runner (hence `setup-node`). For organizations that require
commit-SHA pinning, see [Troubleshooting](#troubleshooting).

## What it does

1. Downloads that release's `@callsign/cli` tarball from its GitHub Release and checks its
   SHA-256 against the hash written in the action's own repository. It never uses npm for Callsign
   itself, and stops without installing if the hash differs. The CLI's own small dependencies
   (parser, argument parsing) come from the npm registry, installed outside your project.
2. Runs `callsign check --json` in your project. The job fails when the check fails, with readable
   output in the workflow log and job summary (including configuration or registry error details on
   exit code 2). For located issues, the action emits inline file and line pull request annotations
   (capped at 10 per step; any remaining issues are noted in the job summary and listed in the
   workflow log). On pull requests it also compares the registry with the base branch, so a removed
   code or replaced identifier fails the check.
3. On pull requests, runs `callsign diff` against the base branch and adds the result to the job
   summary (and, if you ask, as a pull request comment).

## Inputs

| Input | Default | Meaning |
|---|---|---|
| `working-directory` | `.` | Project folder, relative to the repository root. Leave this at `.` for package-manager [monorepos](monorepos.md) (pnpm, npm, Yarn, Bun): one root step checks every configured package and enforces cross-package `namespace-conflict` validation without downloading the CLI repeatedly. Set `working-directory` only for a non-workspace subdirectory. |
| `enforcement` | from `callsign.config.json` | `strict` or `baseline` overrides `callsign.config.json`; empty or `default` defers to `callsign.config.json`. See [Enforcement levels](cli.md#enforcement-levels). |
| `changed-only` | `false` | On pull requests, report only issues in files the pull request changed (like [`check --changed`](cli.md#checking-only-changed-files)). Pushes always check everything. |
| `registry-history` | `true` | On pull requests, also run [`check --base`](cli.md#check) against the base branch: fail if a code was removed, a retired record was rewritten or an error's identifier was replaced. `fetch-depth: 0` is the reliable setup; a shallow checkout is deepened automatically, and if the base branch still cannot be found it warns and skips. |
| `allow-identifier-changes` | `false` | With `registry-history`, accept a deliberate replacement of an error's code. |
| `diff` | `true` | On pull requests, add `callsign diff` against the base branch to the job summary. |
| `comment` | `false` | Also post the diff as a pull request comment, updated in place on each push. Requires `diff: true` on pull requests (setting `comment: true` with `diff: false` emits a warning and skips posting a comment). Needs `pull-requests: write`. In a package-manager monorepo, one root step posts a combined workspace diff; if you run separate steps with different `working-directory` values (for non-workspace subdirectories), each gets its own comment so they do not overwrite each other. Accepts `true`, `1` or `yes`. |
| `github-token` | `${{ github.token }}` | Token used to post the pull request comment. Passed to `action/run.mjs` on every run, read only when `comment` is enabled, and stripped from the environment before running `callsign` or `git`. |

Output: `ok` is `true` when the check passed (useful with `if: always()` steps).

```yaml
    permissions:
      contents: read
      pull-requests: write   # only for `comment: true`
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 0 }
      - uses: actions/setup-node@v4
        with: { node-version: 24 }
      - uses: EvanGribar/Callsign@v0.6.0
        with:
          enforcement: baseline
          changed-only: true
          comment: true
```

Permissions: `contents: read` is all the action needs. Add `pull-requests: write` only for
`comment: true`. `action.yml` passes `INPUT_GITHUB_TOKEN` (defaulting to `${{ github.token }}`) on
every run, `action/run.mjs` reads it only when `comment` is enabled, and strips it from `childEnv`
before spawning `callsign` or `git`. Everything from your source (messages,
file names) is shown in code spans, so a pull request cannot add links or mentions to the comment.
See [Security](security.md).

Comments are only posted for pull requests from the same repository; GitHub gives forks a
read-only token, so there the diff stays in the job summary and a warning says why.

## Troubleshooting

- **"could not find origin/main"**: check out with `fetch-depth: 0`. The check still runs on the
  whole project, and the diff is skipped.
- **Pinning to a SHA**: `uses: EvanGribar/Callsign@<full commit SHA of a release tag>` works too, and
  is what organizations that require SHA pinning should use.
- **Using a branch such as `@main`**: not supported. The action must be a release tag so the pinned
  hash matches the release it installs.
- **Other CI systems**: run `npx --no -- callsign check` from your project instead; see
  [Install and upgrade](install.md).
