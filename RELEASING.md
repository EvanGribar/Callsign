# Releasing

Callsign is distributed through GitHub Releases and coding agent plugins. Nothing is published to
the npm registry. Both packages (`@callsign/cli` and `@callsign/runtime`) share one version and are
released together, and the agent plugin carries the same version.

| Channel | What ships | Where it's defined |
|---|---|---|
| GitHub Releases | `callsign-cli-X.Y.Z.tgz`, `callsign-runtime-X.Y.Z.tgz`, `callsign_runtime-X.Y.Z-py3-none-any.whl`, `callsign-install.mjs`, CycloneDX SBOMs (`*.cdx.json`), `SHA256SUMS`, each with a signed provenance attestation, plus the Go submodule tag `runtimes/go/callsign/vX.Y.Z` | [`.github/workflows/release.yml`](.github/workflows/release.yml) |
| Claude Code plugin | The `callsign` plugin (skills `callsign` and `callsign-setup`) | [`.claude-plugin/marketplace.json`](.claude-plugin/marketplace.json), [`plugins/callsign`](plugins/callsign) |
| Codex plugin | The same plugin directory | [`.agents/plugins/marketplace.json`](.agents/plugins/marketplace.json), [`plugins/callsign/plugin.json`](plugins/callsign/plugin.json) |
| skills.sh | The two skills | [`skills/`](skills) |

The plugin and skills are read straight from the default branch, so they update when changes merge.
The packages only change when a release is cut.

## How releases work

Releases are automated with [release-please](https://github.com/googleapis/release-please):

1. **Write Conventional Commit titles.** PRs are squash-merged, so the PR title becomes the commit on
   `main`. `fix: ...` makes a patch release, `feat: ...` a minor one, and `feat!: ...` or a
   `BREAKING CHANGE:` footer a breaking one (a minor bump while Callsign is below 1.0). `docs:`,
   `chore:`, `ci:`, `test:` and `refactor:` don't trigger a release.
2. **release-please keeps a release PR open** (`chore(main): release X.Y.Z`) and updates it on every
   push to `main`. It bumps the version across all seven versioned files (the root `package.json`,
   `packages/cli/package.json`, `packages/runtime/package.json`, both plugin manifests
   `plugins/callsign/.claude-plugin/plugin.json` and `plugins/callsign/plugin.json`,
   `runtimes/python/pyproject.toml`, and `runtimes/python/src/callsign/__init__.py`) along with
   `.release-please-manifest.json`, and writes the `CHANGELOG.md` entry. A follow-up job in the
   same workflow updates the versioned release URLs across all seven synced docs (`README.md`,
   `docs/install.md`, `docs/languages.md`, `docs/github-action.md`, `docs/security.md`,
   `skills/callsign-setup/SKILL.md`, and `runtimes/python/README.md`) and re-syncs the plugin's
   copy of the skills.
3. **Merging the release PR is the release.** release-please creates the tag `vX.Y.Z` and the GitHub
   release using the GitHub App token, which triggers the Release workflow on the pushed tag. That
   workflow builds, verifies and attaches the tarballs, the Python wheel
   (`callsign_runtime-X.Y.Z-py3-none-any.whl`), `callsign-install.mjs`, SBOMs and `SHA256SUMS`,
   pushes the Go submodule tag `runtimes/go/callsign/vX.Y.Z`, adds install instructions to the
   release notes, and re-verifies from the public URLs.

Claude Code keeps users on a plugin version until it changes, so the plugin version bump in the
release PR is what delivers skill updates to them.

### Supply-chain notes

The Release workflow signs build provenance for every asset (`actions/attest-build-provenance`,
using its `publish` job permissions `id-token: write` and `attestations: write`) and then
verifies each attestation with `gh attestation verify` against the published files. The CLI tarball
contains an `npm-shrinkwrap.json` generated from `pnpm-lock.yaml` by `scripts/shrinkwrap.mjs`, and
`scripts/sbom.mjs` writes the SBOMs; both run inside `pnpm pack:release`. Actions are pinned by full
commit SHA (`node scripts/check-workflows.mjs` enforces it); Dependabot keeps the pins current.
See [docs/security.md](docs/security.md).

### One-time setup

Create and install a dedicated GitHub App so `.github/workflows/release-please.yml` can mint
short-lived installation tokens instead of falling back to `GITHUB_TOKEN` (which does not trigger
required CI and CodeQL checks on release PRs):

1. **Create a GitHub App** (Settings -> Developer settings -> GitHub Apps -> New GitHub App):
   - Disable **Webhook -> Active** (the app does not need to receive webhooks).
   - Set **Repository permissions**:
     - **Contents**: `Read and write`
     - **Pull requests**: `Read and write`
     - Leave all other permissions unset (`No access`).
   - Set **Where can this GitHub App be installed?** to **Only on this account**.
2. **Generate a private key** on the app's settings page (downloads a `.pem` file).
3. **Install the GitHub App** on `EvanGribar/Callsign` only (**Only select repositories** ->
   `EvanGribar/Callsign`).
4. **Add repository secrets** (Settings -> Secrets and variables -> Actions -> New repository secret):
   - `RELEASE_PLEASE_APP_ID`: the GitHub App's **Client ID** (recommended; numeric App ID is also
     accepted).
   - `RELEASE_PLEASE_APP_PRIVATE_KEY`: the full contents of the generated `.pem` private key.

If either secret is missing, `release-please.yml` fails fast during its preflight check instead of
opening an unmergeable PR with `GITHUB_TOKEN`.

## First release (v0.1.0)

v0.1.0 is cut by hand. release-please starts from it (the manifest says `0.1.0` and
`bootstrap-sha` in `release-please-config.json` is the commit before release-please was added), so
its first release PR will be for the version after 0.1.0.

1. In one small PR titled `chore: prepare v0.1.0`: change `## [0.1.0] - Unreleased` in
   `CHANGELOG.md` to the release date, and remove "not released yet" from the status line at the top
   of `README.md`. Merge it.
2. Tag that merge commit and push the tag:

   ```bash
   git checkout main && git pull
   git tag v0.1.0 && git push origin v0.1.0
   ```

3. Watch the **Release** workflow. When it is green, check the release page lists
   `callsign-cli-0.1.0.tgz`, `callsign-runtime-0.1.0.tgz` and `SHA256SUMS`, then try the agent path
   once: install the plugin and ask the agent to set Callsign up in a scratch project.

Until the first release exists, the `callsign-setup` skill (which looks up the latest release)
has nothing to install.

## Dry run and manual releases

- **Dry run:** run the **Release** workflow by hand from the Actions tab. It builds and verifies the
  tarballs and uploads them as a workflow artifact without touching any release.
- **Manual release:** pushing a `vX.Y.Z` tag still runs the Release workflow and creates the release.
  The version must already be `X.Y.Z` in all seven versioned files (`package.json`,
  `packages/cli/package.json`, `packages/runtime/package.json`, both plugin manifests,
  `runtimes/python/pyproject.toml`, and `runtimes/python/src/callsign/__init__.py`;
  `pnpm plugins:check` verifies all seven files and all seven synced docs). Prefer the release PR.

For any release, the Release workflow:

1. runs the typecheck and tests, and fails if the tag doesn't match both package versions;
2. builds both tarballs with `pnpm pack` (which rewrites any `workspace:` ranges), packs the Python
   wheel (`callsign_runtime-X.Y.Z-py3-none-any.whl`), generates `callsign-install.mjs` and the
   CycloneDX SBOMs, and writes `SHA256SUMS`;
3. installs the Next.js demo from those tarballs by URL with npm and with pnpm, checks that the
   lockfile pins each URL with an integrity hash, reinstalls from the lockfile alone, then runs
   `callsign check`, a production build and the end-to-end test;
4. attests build provenance for every file in `release/`, attaches the tarballs, Python wheel,
   installer, SBOMs and `SHA256SUMS` to the GitHub release `vX.Y.Z` (creating it if
   release-please hasn't), puts install instructions above the changelog entry in its notes, and
   pushes the Go submodule tag `runtimes/go/callsign/vX.Y.Z`;
5. downloads the published assets, checks them against `SHA256SUMS` and verifies their build
   provenance attestations, and repeats the demo install from the real release URLs.

A release's assets are its install URLs, so don't delete or replace them after publishing. If a
release is broken, merge a `fix:` and release a new patch version.

## Checking locally

```bash
pnpm pack:release                       # release/callsign-*.tgz and release/SHA256SUMS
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
  release first shipped each command, and marks the ones on `main` only as `unreleased`.
  After changing the CLI's commands, run `pnpm skills:sync` and commit the result.
- `scripts/verify-packaged-workflow.mjs` (CI, and the Release workflow before publishing) installs
  the tarballs in a clean TypeScript project and runs the commands the skills describe.
- `scripts/verify-packaged-integrations.mjs` (same places) installs the tarballs next to the real
  Express, Hono and Fastify and checks that each adapter answers with the registered code, that the
  Next.js handlers, the Sentry/OpenTelemetry/Pino helpers and every `@callsign/runtime/*` entry
  point (ESM and CommonJS) work, and that a two-package monorepo behaves. The Next.js example app is
  built and driven by `verify-tarball-install.mjs`.

## The pinned release in the setup skill

`skills/callsign-setup/SKILL.md` pins one release by URL and SHA-256 (between the
`callsign:pinned-release` markers), so an agent can install without the GitHub API or "latest"
lookups, and check its downloads before installing. `scripts/pinned-release.mjs` owns that block:

- release PR: the sync job builds the tarballs and runs `pinned-release.mjs --write --built release`;
- tag build: `--built release` fails the release if the hashes differ from what was just built;
- after publishing: `--published` fails if the hashes differ from the published `SHA256SUMS`;
- every PR: the block must be well-formed and pin the current package version.

Between releases the block keeps the last release's published hashes, even though `main` builds
different tarballs. Never edit it by hand, and never take its hashes from a local `release/` folder.
