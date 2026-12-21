# CI and git hook recipes

**In short:** run `callsign check` on every change, and `callsign diff --markdown` if you want
reviewers to see error-code changes. Below are copy-pasteable recipes for GitLab CI, CircleCI and
Buildkite, and for local git hooks (pre-commit, lefthook, husky). GitHub Actions has its own
[Action](github-action.md). Every recipe installs a pinned release and verifies its SHA-256 hash; none
pipes a download into a shell.

Callsign stays local and deterministic: no recipe calls a network service other than downloading
the release you pinned. The examples are for v0.7.0. Take the current version from the
[releases page](https://github.com/EvanGribar/Callsign/releases).

## Two ways to get the CLI into CI

**A. The CLI is already a dev dependency** (JavaScript/TypeScript projects set up with the
[installer](install.md)). The lockfile pins the release by URL and integrity hash, so CI only
installs your dependencies and runs `callsign`:

```bash
npm ci                       # or: pnpm install --frozen-lockfile / yarn install --immutable
npx --no -- callsign check   # with pnpm: pnpm exec callsign check
```

**B. No Node project** (Python, Go, Java and so on), or you do not want it in `package.json`. Download the
CLI tarball and `SHA256SUMS` from the release, verify, and install into a throwaway folder. This
snippet is the building block the recipes below reuse:

```bash
V=0.7.0
BASE=https://github.com/EvanGribar/Callsign/releases/download/v$V
curl -fsSLO "$BASE/callsign-cli-$V.tgz"
curl -fsSLO "$BASE/SHA256SUMS"
sha256sum --check --ignore-missing SHA256SUMS      # exits non-zero on any mismatch
npm install --prefix .callsign/cli --no-audit --no-fund "./callsign-cli-$V.tgz"
export PATH="$PWD/.callsign/cli/node_modules/.bin:$PATH"
callsign --version
```

On macOS runners without `sha256sum`, use `shasum -a 256 --check --ignore-missing SHA256SUMS`.
Needs Node.js ^22.18.0 or >=24.11.0 and `curl`. Keep `.callsign/cli/` and the downloaded files out of
version control.

To change the version, edit `V` in one place, and review the hash list in `SHA256SUMS` when you do.

## What to run

| Goal | Command | Exit code |
|---|---|---|
| Fail the build on missing, duplicated or stale codes | `callsign check` | 1 on any issue |
| Strict handling of ambiguous locations | `callsign check --strict` (or `--baseline` to allow existing ones) | 1 on any issue |
| Also verify the registry history against the target branch | `callsign check --base origin/main` | 1 on lost or reused codes |
| Review comment text for pull requests | `callsign diff origin/main --markdown` | 0 |

`--base` and `diff` need the target branch in the clone, so fetch enough history (the recipes set
this up). `diff <revision>` compares with the point where your branch split off. See the
[CLI reference](cli.md#check) for every flag, and [`diff`](cli.md#diff) for its output.

## GitLab CI

```yaml
# .gitlab-ci.yml
callsign:
  image: node:22
  variables:
    GIT_DEPTH: "0"          # full history so --base and diff can read the target branch
    CALLSIGN_VERSION: "0.7.0"
  script:
    - BASE=https://github.com/EvanGribar/Callsign/releases/download/v$CALLSIGN_VERSION
    - curl -fsSLO "$BASE/callsign-cli-$CALLSIGN_VERSION.tgz"
    - curl -fsSLO "$BASE/SHA256SUMS"
    - sha256sum --check --ignore-missing SHA256SUMS
    - npm install --prefix .callsign/cli --no-audit --no-fund "./callsign-cli-$CALLSIGN_VERSION.tgz"
    - export PATH="$PWD/.callsign/cli/node_modules/.bin:$PATH"
    - callsign check
    - |
      if [ -n "$CI_MERGE_REQUEST_TARGET_BRANCH_NAME" ]; then
        git fetch origin "$CI_MERGE_REQUEST_TARGET_BRANCH_NAME"
        callsign check --base "origin/$CI_MERGE_REQUEST_TARGET_BRANCH_NAME"
        callsign diff "origin/$CI_MERGE_REQUEST_TARGET_BRANCH_NAME" --markdown > callsign-diff.md
      fi
  artifacts:
    when: always
    paths: [callsign-diff.md]
  rules:
    - if: $CI_PIPELINE_SOURCE == "merge_request_event"
    - if: $CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH
```

Posting `callsign-diff.md` as a merge request note needs a token and is left to you; the file is
kept as a job artifact. For Code Quality or other reports, `callsign check --format json` prints
structured results.

## CircleCI

```yaml
# .circleci/config.yml
version: 2.1
jobs:
  callsign:
    docker:
      - image: cimg/node:22.18
    environment:
      CALLSIGN_VERSION: "0.7.0"
    steps:
      - checkout
      - run:
          name: Install Callsign (verified)
          command: |
            BASE=https://github.com/EvanGribar/Callsign/releases/download/v$CALLSIGN_VERSION
            curl -fsSLO "$BASE/callsign-cli-$CALLSIGN_VERSION.tgz"
            curl -fsSLO "$BASE/SHA256SUMS"
            sha256sum --check --ignore-missing SHA256SUMS
            npm install --prefix .callsign/cli --no-audit --no-fund "./callsign-cli-$CALLSIGN_VERSION.tgz"
      - run:
          name: callsign check
          command: |
            export PATH="$PWD/.callsign/cli/node_modules/.bin:$PATH"
            callsign check
workflows:
  errors:
    jobs: [callsign]
```

CircleCI's `checkout` is a full clone for branch builds. To compare with the target branch, add
`git fetch origin main` and `callsign check --base origin/main`.

## Buildkite

```yaml
# .buildkite/pipeline.yml
steps:
  - label: ":telephone_receiver: callsign check"
    command:
      - export CALLSIGN_VERSION=0.7.0
      - BASE=https://github.com/EvanGribar/Callsign/releases/download/v$$CALLSIGN_VERSION
      - curl -fsSLO "$$BASE/callsign-cli-$$CALLSIGN_VERSION.tgz"
      - curl -fsSLO "$$BASE/SHA256SUMS"
      - sha256sum --check --ignore-missing SHA256SUMS
      - npm install --prefix .callsign/cli --no-audit --no-fund "./callsign-cli-$$CALLSIGN_VERSION.tgz"
      - export PATH="$$PWD/.callsign/cli/node_modules/.bin:$$PATH"
      - callsign check
      - |
        if [ "$$BUILDKITE_PULL_REQUEST" != "false" ]; then
          git fetch origin "$$BUILDKITE_PULL_REQUEST_BASE_BRANCH"
          callsign check --base "origin/$$BUILDKITE_PULL_REQUEST_BASE_BRANCH"
          callsign diff "origin/$$BUILDKITE_PULL_REQUEST_BASE_BRANCH" --markdown | buildkite-agent annotate --style info --context callsign
        fi
```

`$$` keeps Buildkite from substituting variables when it uploads the pipeline. Run it on an agent
with Node.js ^22.18.0 or >=24.11.0 (or in your own pinned container) and full history for the
checkout.

## Local git hooks

Hooks run on your machine, so keep them fast. `callsign check --staged` reports only issues in
files staged in the git index (it cannot be combined with paths, `--changed` or `--fix`), and
`callsign check --changed` reports issues in everything you have modified since `HEAD`. Callsign
still analyzes the whole project and only filters what it reports, so a hook never hides a problem
you introduced. CI should still run the full `callsign check`.

### pre-commit

pre-commit runs hooks with your normal `PATH`, which does not include a project's
`node_modules/.bin`. So point the hook at the CLI you installed. With option A (a dev dependency):

```yaml
# .pre-commit-config.yaml
repos:
  - repo: local
    hooks:
      - id: callsign-check-staged
        name: callsign check (staged)
        entry: npx --no -- callsign check --staged
        language: system
        pass_filenames: false
        always_run: true
```

With option B, use `entry: .callsign/cli/node_modules/.bin/callsign check --staged`.

If `callsign` is already on your `PATH`, you can instead use the hooks this repository ships in
[`.pre-commit-hooks.yaml`](../.pre-commit-hooks.yaml):

```yaml
repos:
  - repo: https://github.com/EvanGribar/Callsign
    rev: v0.7.0
    hooks:
      - id: callsign-check-staged
```

Use `callsign-check` there to pass the changed file names to `callsign check` as paths.

### lefthook

```yaml
# lefthook.yml
pre-commit:
  commands:
    callsign:
      run: npx --no -- callsign check --staged
```

### husky

```bash
# .husky/pre-commit
npx --no -- callsign check --staged
```

For pnpm use `pnpm exec callsign check --staged`. If the hook says a code is missing, run
`callsign generate --staged`, review the diff and commit again.

## Troubleshooting

- **`sha256sum: WARNING: no file was checked`**: the tarball name in `SHA256SUMS` does not match the one
  you downloaded. Check `V` and the file name.
- **`check --base` cannot find the branch**: the clone is shallow or the branch is not fetched. Fetch it
  (`git fetch origin main`) and use full history (`GIT_DEPTH: "0"` on GitLab, `fetch-depth: 0` elsewhere).
- **Something already wrote codes in CI**: `check` never writes. Only `generate` and `check --fix` do.
