# Releasing

Callsign is distributed through GitHub Releases, npm (`@callsign-dev/cli` and `@callsign-dev/runtime` via
OIDC Trusted Publishing with provenance), and coding agent plugins. The CLI, the runtime, every
native runtime library and the agent plugin share one version and are released together.

| Channel | What ships | Where it's defined |
|---|---|---|
| GitHub Releases | The [files below](#what-a-release-contains), each with a signed provenance attestation, plus the Go submodule tag `runtimes/go/callsign/vX.Y.Z` | [`.github/workflows/release.yml`](.github/workflows/release.yml) |
| npm | `@callsign-dev/runtime` and `@callsign-dev/cli` (the exact bundled `.tgz` tarballs verified above, published with `--provenance` via OIDC Trusted Publishing and no `NPM_TOKEN`) | [`.github/workflows/release.yml`](.github/workflows/release.yml) (`publish-npm`) |
| Claude Code plugin | The `callsign` plugin (skills `callsign` and `callsign-setup`) | [`.claude-plugin/marketplace.json`](.claude-plugin/marketplace.json), [`plugins/callsign`](plugins/callsign) |
| Codex plugin | The same plugin directory | [`.agents/plugins/marketplace.json`](.agents/plugins/marketplace.json), [`plugins/callsign/plugin.json`](plugins/callsign/plugin.json) |
| skills.sh | The two skills | [`skills/`](skills) |

The plugin and skills are read straight from the default branch, `main`, so they update when `nightly`
is promoted.
The packages only change when a release is cut.

## Branches

| Branch | Role | What merges into it |
|---|---|---|
| `nightly` | Staging: everything finished, released or not | Every pull request and the release PR, squash-merged |
| `main` | Production, and the default branch, because plugin and skill users install from it | `nightly`, to publish each release, and `hotfix/*` for urgent fixes |

The `Base branch` workflow fails any other pull request into `main`. Both branches must be covered by
the repository ruleset, which also stops GitHub from deleting `nightly` when it merges into `main`.

**To ship:**

1. Merge the release PR into `nightly`. This publishes nothing.
2. The `Promote` workflow opens (or updates) a pull request from `nightly` to `main` titled
   `Promote X.Y.Z to main`, with that version's changelog entry as its body. Review it and merge it
   with **Create a merge commit**. That merge publishes the release, so a version never appears under
   Releases before `main` has it.

The `Promote` workflow runs on every push to `nightly` and can also be run by hand
(`workflow_dispatch`). It does nothing when `main` already has `nightly`'s version, when `nightly` is
not newer than `main`, or when the tag `vX.Y.Z` already exists. It never merges the pull request.

Nothing has to be merged back afterwards, and other pull requests can keep merging into `nightly`
throughout. A release is always built from the release PR's own commit, so whatever merges after it is
listed in the next changelog, even if the same promotion brings it to `main`. release-please opens no
new release PR until the merged one is published.

**Hotfix:** open a `hotfix/*` pull request into `main`, then a pull request from `main` to `nightly`
(also a merge commit) so the next release includes it. A hotfix to the packages reaches users only
with a release; a hotfix to the plugin's skills is live once it is on `main`.

Never squash or rebase a pull request between the two branches: release-please finds the last release
by its commit, and a squash hides it.

## What a release contains

`pnpm pack:release` builds all of it into `release/`:

| File | What it is |
|---|---|
| `callsign-cli-X.Y.Z.tgz` | The CLI, with its dependencies bundled in and their licenses in `THIRD-PARTY-LICENSES.txt` |
| `callsign-runtime-X.Y.Z.tgz` | The JavaScript runtime, no dependencies |
| `callsign-cli-bundle-X.Y.Z.mjs` | The CLI as one file, which the GitHub Action downloads and checks against the hash pinned in the setup skill |
| `callsign_runtime-X.Y.Z-py3-none-any.whl` | Python runtime |
| `callsign-runtime-jvm-X.Y.Z.jar`, `.pom` | Java and Kotlin runtime |
| `Callsign.Runtime.X.Y.Z.nupkg` | C# runtime |
| `callsign-runtime-X.Y.Z.gem` | Ruby runtime |
| `callsign-runtime-php-X.Y.Z.zip` | PHP runtime |
| `callsign-install.mjs` | The installer, with this release's URLs and hashes written into it |
| `callsign-cli-X.Y.Z.cdx.json`, `callsign-runtime-X.Y.Z.cdx.json`, `callsign_runtime-X.Y.Z-py3-none-any.cdx.json` | CycloneDX SBOMs for the CLI tarball, the JavaScript runtime tarball and the Python wheel. The JVM, C#, Ruby and PHP libraries have none: each is one source file with no dependencies |
| `SHA256SUMS` | The hash of every file above |

## How releases work

Releases are automated with [release-please](https://github.com/googleapis/release-please):

1. **Write Conventional Commit titles.** PRs are squash-merged into `nightly`, so the PR title becomes the
   commit there. `fix: ...` makes a patch release, `feat: ...` a minor one, and `feat!: ...` or a
   `BREAKING CHANGE:` footer a breaking one: a new major version from 1.0 on, which
   [the stability promise](docs/compatibility.md) allows only with a migration path. `docs:`,
   `chore:`, `ci:`, `test:` and `refactor:` don't trigger a release. To choose the version yourself
   (as for 1.0.0), put `Release-As: X.Y.Z` on its own line at the end of the commit message.
2. **release-please keeps a release PR open** (`chore(nightly): release X.Y.Z`) into `nightly` and
   updates it on every push to `nightly`, including pushes that leave the release notes unchanged
   (`always-update`), so the release PR's pinned hashes are recomputed for what it will release. It bumps the version in
   the root `package.json` and in every file listed under `extra-files` in
   [`release-please-config.json`](release-please-config.json) (both packages, both plugin manifests
   and the native libraries), along with `.release-please-manifest.json`, and writes the
   `CHANGELOG.md` entry. A follow-up job in the same workflow updates the versioned release URLs in
   the docs that `scripts/check-plugins.mjs` lists (`versionedDocs`), records the new release for the
   compatibility tests, pins its hashes in the setup skill and re-syncs the plugin's copy of the
   skills.
3. **Approve the release PR's checks.** GitHub holds the workflows of a pull request opened by a bot
   until a maintainer clicks **Approve workflows to run** on it.
4. **Merging `nightly` into `main` publishes the release.** Merging the release PR only puts the new
   version on `nightly`; the `Promote` workflow then opens the `nightly` → `main` pull request with
   the release notes ready. When `main` holds a version that has no tag, `release-please.yml` creates the
   tag `vX.Y.Z` on the release PR's commit and the GitHub release, then calls the Release workflow,
   which builds, verifies and attaches
   [every file](#what-a-release-contains), pushes the Go submodule tag, writes the release notes with
   `scripts/release-notes.mjs`, and re-verifies from the public URLs.

The release notes are the install instructions, that version's `CHANGELOG.md` section, and a
`## Contributors` list of the commit authors between the previous release tag and this one (bots
excluded, GitHub logins as @-mentions, in alphabetical order). The Release workflow checks out full
history and tags (`fetch-depth: 0`) for it; when history is shallow or no previous tag exists, the
Contributors section is omitted.

Claude Code keeps users on a plugin version until it changes, so the plugin version bump in the
release PR is what delivers skill updates to them.

### Supply-chain notes

The Release workflow signs build provenance for every file in `release/` (`actions/attest-build-provenance`; it needs
`id-token: write` and `attestations: write`, which `release-please.yml` grants to its call) and then
verifies each attestation with `gh attestation verify` against the published files. `scripts/bundle-cli.mjs`
bundles all `@callsign-dev/cli` runtime dependencies into the CLI tarball (stripping `dependencies` from its
packed `package.json` and adding `THIRD-PARTY-LICENSES.txt`), and `scripts/sbom.mjs` writes the three CycloneDX
SBOMs (CLI, JavaScript runtime, Python wheel) from the workspace dependency tree (they record the hash of each dependency and of the package); both run inside `pnpm pack:release`. Actions are pinned by full
commit SHA (`node scripts/check-workflows.mjs` enforces it); Dependabot keeps the pins current.
See [docs/security.md](docs/security.md).

### One-time setup

- Settings, Actions, General: turn on **Allow GitHub Actions to create and approve pull requests**,
  so release-please can open its PR.
- The release PR needs no secret. GitHub doesn't start workflows for commits that the default
  `GITHUB_TOKEN` pushes, so after each update the `release-pr-checks` job in `release-please.yml`
  starts CI and CodeQL on the release PR branch with `workflow_dispatch`. Those runs are an early
  signal; they do not count as the ruleset's required checks, which is why step 3 above is needed.
- The promotion PR needs no secret either: without one it still opens, but GitHub holds its
  `pull_request` workflows at **action_required** until a maintainer approves them. Optional: a
  fine-grained personal access token for this repository (Contents and Pull requests: read and write)
  as the secret `RELEASE_PLEASE_TOKEN`. When set, both `release-please.yml` and `promote.yml` use it,
  so the promotion PR's checks start on their own.
- **npm OIDC Trusted Publishing (one-time setup, no `NPM_TOKEN` secret):**
  1. Create (or confirm ownership of) the `@callsign-dev` organization on npmjs.com. (`@callsign`,
     `callsign`, and `callsign-cli` are unavailable / owned by unrelated accounts.)
  2. Claim both package names with a one-time manual publish from the verified GitHub Release
     tarballs (npm requires a package to exist before a Trusted Publisher can be attached):
     ```bash
     gh release download vX.Y.Z --repo EvanGribar/Callsign --pattern '*.tgz'
     npm publish callsign-runtime-X.Y.Z.tgz --access public
     npm publish callsign-cli-X.Y.Z.tgz --access public
     ```
  3. On npmjs.com, open **Settings → Trusted Publishing** for **both** `@callsign-dev/runtime` and
     `@callsign-dev/cli` and add GitHub Actions with:
     - **Organization / User:** `EvanGribar`
     - **Repository:** `Callsign`
     - **Workflow filename:** `release-please.yml` *(npm validates the top-level caller workflow
       when `release-please.yml` invokes `release.yml` via `workflow_call`)*
     - **Environment:** leave blank

  The `publish-npm` job in `release.yml` runs only when invoked from `release-please.yml`
  (manual tag pushes skip npm publish because Trusted Publishing binds to one top-level workflow
  filename) and only after `publish` and `verify-release` pass. It downloads the published GitHub
  Release tarballs, verifies `SHA256SUMS` and their Sigstore attestations, requires npm ≥ 11.5.1
  (failing explicitly instead of running a floating `npm@latest` install under `id-token: write`),
  skips any version already on npm, and publishes with `npm publish --access public --provenance`.

## Before merging a release PR

1. Its checks are green, and its last commit is the workflow's own `chore: sync versioned install URLs
   and plugin skills` (nobody else pushed to it).
2. A [dry run](#dry-run-and-manual-releases) of the Release workflow on the release PR's branch passed.
3. The changelog says what a user will notice. To change what a merged pull request contributed, add a
   block to its body that starts with `BEGIN_COMMIT_OVERRIDE` and ends with `END_COMMIT_OVERRIDE`,
   and run the release-please workflow again. The block **replaces** the commit message, so repeat
   the original `fix: ...` or `feat: ...` line in it along with the new ones.
4. For a new major version: every `0.x` or earlier-major record in `compat/releases/` still replays,
   and [Upgrading](docs/install.md#upgrading) says what changes. The Go library's module path also
   has to end in `/v2`, `/v3` and so on from 2.0; 1.x needs nothing.

## Dry run and manual releases

- **Dry run:** run the **Release** workflow by hand from the Actions tab, on the release PR's branch
  (`release-please--branches--nightly--components--callsign`). On `nightly` it fails between releases: the
  setup skill still pins the last release's hashes there, and the build checks them. It builds and verifies
  every file and uploads them as a workflow artifact without touching any release. Attestations are
  the one part it does not cover, because only a published release is signed.
- **Manual release:** pushing a `vX.Y.Z` tag still runs the Release workflow and creates the release.
  The version must already be `X.Y.Z` in every versioned file and doc (`pnpm plugins:check` verifies
  them), and the setup skill must already pin the hashes of what the tag builds. Prefer the release PR.

For any release, the Release workflow:

1. runs the typecheck and tests, and fails if the tag doesn't match the package versions;
2. builds [every file](#what-a-release-contains) and `SHA256SUMS`, and fails if the hashes differ from
   the ones the setup skill pins;
3. installs them the way a user would: the Next.js demo from tarball URLs with npm and with pnpm
   (lockfile hashes, clean reinstall, production build, end-to-end test), the native libraries with
   their own package managers, the commands the skills describe, the framework adapters, an upgrade
   from published 0.x releases, and the Next.js error pages;
4. attests build provenance for every file in `release/`, attaches them to the GitHub release
   `vX.Y.Z` (creating it if release-please hasn't), puts install instructions above the changelog
   entry in its notes, and pushes the Go submodule tag;
5. downloads the published assets, checks them against `SHA256SUMS`, verifies their provenance
   attestations and the setup skill's pinned hashes, and repeats the demo install from the real
   release URLs;
6. publishes the verified `callsign-runtime-X.Y.Z.tgz` and `callsign-cli-X.Y.Z.tgz` tarballs to
   npm (`@callsign-dev/runtime` and `@callsign-dev/cli`) via OIDC Trusted Publishing with `--provenance`
   (skipping any version already published).

A release's assets are its install URLs, so don't delete or replace them after publishing. If a
release is broken, merge a `fix:` and release a new patch version. (If the publish job failed halfway,
use "Re-run failed jobs": it publishes the files the build job already made and checked.)

### Verifying a published release by hand

```bash
gh release download vX.Y.Z --repo EvanGribar/Callsign --dir dl && cd dl
sha256sum --check SHA256SUMS
for f in *; do gh attestation verify "$f" --repo EvanGribar/Callsign; done
```

The first check shows the files are the ones the release lists. The second shows GitHub Actions built
them from this repository. An SBOM can be read by any CycloneDX tool, and its package hash is the one
in `SHA256SUMS`.

## Checking locally

```bash
pnpm pack:release                       # every release file; needs a JDK and the .NET SDK for those two
node scripts/verify-native-packages.mjs release
pnpm verify:tarball --serve release     # npm; add --pm pnpm for pnpm, --keep to keep the temp app
pnpm verify:tarball --base-url https://github.com/EvanGribar/Callsign/releases/download/vX.Y.Z
```

`claude plugin validate .` checks the Claude Code marketplace and plugin manifests.

## Directory listings

The plugin can also be listed in each agent's own directory, so people can find it without adding
this repository as a marketplace. Each listing reads `plugins/callsign`, and
`pnpm plugins:check` enforces the rules below in CI.

| Directory | How it updates after the first submission | Listing rules this repository meets |
|---|---|---|
| [Claude directory](https://claude.ai/directory/manage) (Claude Code, claude.ai, Cowork) | Follows `main` and scans each new commit; a passing version is published by a reviewer or by auto-publish | `plugins/callsign/README.md` (40+ words), `license` in the manifest, a square PNG icon at `plugins/callsign/assets/icon.png`, nothing but text and images in the folder |
| [OpenAI plugin directory](https://platform.openai.com/plugins) (Codex, ChatGPT) | Needs a new ZIP for every skill or metadata change, so upload one after each release | `displayName` and `shortDescription` of 30 characters or fewer, at most 3 starter prompts, `composerIcon` and `logo` in `plugins/callsign/assets/` |
| [skills.sh](https://skills.sh/EvanGribar/Callsign) | Nothing to do: it lists the skills in `skills/` as people install them with `npx skills add EvanGribar/Callsign` | A `SKILL.md` with `name` and `description` for each skill |

The icon's source is `plugins/callsign/assets/icon.svg`. The Claude directory takes the icon only
the first time the plugin is submitted, so changing it later doesn't change the listing.

To build the ZIP for the OpenAI directory after a release:

```bash
git checkout vX.Y.Z
cd plugins && zip -r ../callsign-plugin-X.Y.Z.zip callsign -x '*.DS_Store'
```

Run `claude plugin validate ./plugins/callsign` before a first submission to the Claude directory;
it also runs a subset of the directory's own checks.

## Skills and CLI versions

Skills.sh installs the skills from `main`, but agents install the CLI from a tagged release, so the
skills can mention commands that no release has yet. To keep that safe:

- `scripts/skill-compat.mjs` (CI job "Agent plugin manifests and skill compatibility") fails when a
  skill or `docs/agents.md` mentions a command or option the built CLI does not have, or when a
  command shipped in an earlier release disappeared.
- `compat/cli-surface/<version>.json` records each release's commands and options. The
  release-please sync job adds the new release's record on the release PR.
- `compat/releases/<version>/` records what each release's own packages produced (a project with
  its registry and manifest, the shape of every `--json` result, the runtime exports), and
  `packages/cli/test/compat.test.ts` replays all of them against the current build. The sync job
  adds the new release's record with `scripts/compat-capture.mjs`. See
  [docs/compatibility.md](docs/compatibility.md). Never edit an existing record; if a test fails
  because of an intended breaking change, that change waits for the next major version.
- `skills/*/references/cli-versions.md` is generated from those records: it tells an agent which
  release first shipped each command, and marks the ones on `nightly` only as `unreleased`.
  After changing the CLI's commands, run `pnpm skills:sync` and commit the result.
- `scripts/verify-packaged-workflow.mjs` (CI, and the Release workflow before publishing) installs
  the tarballs in a clean TypeScript project and runs the commands the skills describe.
- `scripts/verify-packaged-integrations.mjs` (same places) installs the tarballs next to the real
  Express, Hono and Fastify and checks that each adapter answers with the registered code, that the
  Next.js handlers, the Sentry/OpenTelemetry/Pino helpers and every `@callsign-dev/runtime/*` entry
  point (ESM and CommonJS) work, and that a two-package monorepo behaves. The Next.js example app is
  built and driven by `verify-tarball-install.mjs`.

## The pinned release in the setup skill

`skills/callsign-setup/SKILL.md` pins one release by URL and SHA-256 (between the
`callsign:pinned-release` markers), so an agent can install without the GitHub API or "latest"
lookups, and check its downloads before installing. `scripts/pinned-release.mjs` owns that block:

- release PR: the sync job builds the tarballs and runs `pinned-release.mjs --write --built release`;
- release PR checks: the required plugin-manifest job builds the tarballs again and runs `--built release`,
  so a release PR whose head changed after the sync (for example, nightly merged into it by hand) fails
  before it can merge. Let release-please rebuild the release PR instead of pushing to it;
- tag build: `--built release` fails the release if the hashes differ from what was just built;
- after publishing: `--published` fails if the hashes differ from the published `SHA256SUMS`;
- every PR: the block must be well-formed and pin the current package version.

Between releases the block keeps the last release's published hashes, even though `nightly` builds
different tarballs. Never edit it by hand, and never take its hashes from a local `release/` folder.
