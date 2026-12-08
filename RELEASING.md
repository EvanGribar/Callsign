# Releasing

Callsign is distributed through GitHub Releases and coding agent plugins. Nothing is published to
the npm registry. Both packages (`@callsign/cli` and `@callsign/runtime`) share one version and are
released together, and the agent plugin carries the same version.

| Channel | What ships | Where it's defined |
|---|---|---|
| GitHub Releases | `callsign-cli-X.Y.Z.tgz`, `callsign-runtime-X.Y.Z.tgz`, `SHA256SUMS` | [`.github/workflows/release.yml`](.github/workflows/release.yml) |
| Claude Code plugin | The `callsign` plugin (skills `callsign` and `callsign-setup`) | [`.claude-plugin/marketplace.json`](.claude-plugin/marketplace.json), [`plugins/callsign`](plugins/callsign) |
| Codex plugin | The same plugin directory | [`.agents/plugins/marketplace.json`](.agents/plugins/marketplace.json), [`plugins/callsign/plugin.json`](plugins/callsign/plugin.json) |
| skills.sh | The two skills | [`skills/`](skills) |

The plugin and skills are read straight from the default branch, so they update when changes merge.
The packages only change when a release is cut.

## First release (v0.1.0)

Versions are already `0.1.0` everywhere and the changelog has a single `0.1.0` section. To ship it:

1. In one small PR: change `## [0.1.0] - Unreleased` in `CHANGELOG.md` to the release date, and
   remove "not released yet" from the status line at the top of `README.md`. Merge it.
2. Tag that merge commit `v0.1.0` and push the tag (step 5 below).
3. Watch the **Release** workflow. When it is green, check the release page lists
   `callsign-cli-0.1.0.tgz`, `callsign-runtime-0.1.0.tgz` and `SHA256SUMS`, then try the agent path
   once: install the plugin and ask the agent to set Callsign up in a scratch project.

Until the first release exists, the `callsign-setup` skill (which looks up the latest release)
has nothing to install.

## Cutting a release

1. Bump `version` to `X.Y.Z` in all four places:
   `packages/cli/package.json`, `packages/runtime/package.json`,
   `plugins/callsign/.claude-plugin/plugin.json` and `plugins/callsign/plugin.json`.
   Claude Code keeps users on a plugin version until it changes, so the plugin bump is what delivers
   skill updates to them.
2. If a skill changed, run `pnpm plugins:sync`. `pnpm plugins:check` (also run in CI) fails when
   the plugin's copy of a skill or any version is out of step.
3. Move the `Unreleased` notes in `CHANGELOG.md` under `## [X.Y.Z] - YYYY-MM-DD` and update the
   links at the bottom. The release notes are built from that section.
4. Optional dry run: run the **Release** workflow by hand from the Actions tab. It builds and
   verifies the tarballs and uploads them as a workflow artifact without creating a release.
5. Merge to `main`, then tag the merge commit and push the tag:

   ```bash
   git checkout main && git pull
   git tag vX.Y.Z && git push origin vX.Y.Z
   ```

The Release workflow then:

1. runs the typecheck and tests, and fails if the tag doesn't match both package versions;
2. builds both tarballs with `pnpm pack` (which rewrites any `workspace:` ranges) and writes
   `SHA256SUMS`;
3. installs the Next.js demo from those tarballs by URL with npm and with pnpm, checks that the
   lockfile pins each URL with an integrity hash, reinstalls from the lockfile alone, then runs
   `callsign check`, a production build and the end-to-end test;
4. creates the GitHub release `vX.Y.Z` with the tarballs and `SHA256SUMS` attached;
5. downloads the published assets, checks them against `SHA256SUMS`, and repeats the demo install
   from the real release URLs.

A release's assets are its install URLs, so don't delete or replace them after publishing. If a
release is broken, publish a new patch version.

## Checking locally

```bash
pnpm pack:release                       # release/callsign-*.tgz and release/SHA256SUMS
pnpm verify:tarball --serve release     # npm; add --pm pnpm for pnpm, --keep to keep the temp app
pnpm verify:tarball --base-url https://github.com/EvanGribar/Callsign/releases/download/vX.Y.Z
```

`claude plugin validate .` checks the Claude Code marketplace and plugin manifests.
