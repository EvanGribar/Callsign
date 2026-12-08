# Changelog

All notable changes to Callsign are documented here. The project uses
[Semantic Versioning](https://semver.org/), and both packages share one version number.
After 0.1.0, [release-please](https://github.com/googleapis/release-please) writes the entries
from [Conventional Commits](https://www.conventionalcommits.org/) on `main`; see
[RELEASING.md](RELEASING.md).

## [0.2.0](https://github.com/EvanGribar/Callsign/compare/v0.1.0...v0.2.0) (2026-12-08)


### Features

* **cli:** fix duplicate codes and inspect older releases ([#14](https://github.com/EvanGribar/Callsign/issues/14)) ([f6491ff](https://github.com/EvanGribar/Callsign/commit/f6491ff6f691bdd076aab6dcafe918204fe26c35))
* **cli:** fix hints in check --json and check --changed ([#13](https://github.com/EvanGribar/Callsign/issues/13)) ([97d8bad](https://github.com/EvanGribar/Callsign/commit/97d8badf3ae7f0478a38343fb7a5497c9a7e33c2))
* **cli:** follow helper-object throws and resolve registry merge conflicts ([#19](https://github.com/EvanGribar/Callsign/issues/19)) ([3e125e8](https://github.com/EvanGribar/Callsign/commit/3e125e8d145123b3f101ddc55b9fe30ed291d53e))

## [0.1.0] - 2026-12-07

First public release. Callsign is distributed through GitHub Releases (package tarballs with
`SHA256SUMS`) and coding agent plugins. It is not published to the npm registry.

### Added

- `@callsign/cli`: Babel-based scanner, line-independent registry (`.callsign/errors.json`)
  and the `callsign` command with `init`, `scan`, `generate`, `check`, `inspect`, `list`
  and `manifest`. Every command supports `--json`.
- Detection of supported error sites: `throw new X(...)` and `Error(...)` without `new` for the
  built-in error types; custom error classes whose `extends` chain ends at a built-in error,
  declared locally or imported from scanned files (relative imports, aliases, re-exports,
  barrels, default exports and CommonJS); error factories where every `return` creates an
  error; and `Promise.reject(<error>)` and `reject(<error>)` in Promise executors. The registry
  `kind` of a custom error is its class name.
- Ambiguous locations (package imports, path aliases, member expressions, unproven classes or
  factories) are reported by `scan` and `generate` under `ambiguous` with a reason, and never
  transformed.
- `@callsign/runtime`: dependency-free `identify()`, `getErrorCode()`, `findErrorCode()`,
  `isIdentified()` and `createIncidentId()`, for ES modules and CommonJS.
- `@callsign/runtime/http`: RFC 9457 problem details responses.
- `@callsign/runtime/next`: Next.js App Router helpers (`withCallsign`,
  `withExposedErrorCode`, `parseErrorDigest`, `createOnRequestError`).
- Agent skill (`skills/callsign/SKILL.md`) for investigating and registering errors.
- Next.js demo app with an end-to-end test against a production build.
- Release workflow that builds, verifies and attaches the package tarballs to a GitHub release.
- CI check that the Next.js demo installs from tarball URLs with npm and pnpm, including the
  lockfile, a clean install from it and a production build.
- Claude Code plugin marketplace (`.claude-plugin/marketplace.json`), Codex plugin marketplace
  (`.agents/plugins/marketplace.json`) and the shared `callsign` plugin in `plugins/callsign`.
- `callsign-setup` agent skill: install Callsign from GitHub Releases, configure and upgrade it.
  Both skills install through skills.sh (`npx skills add EvanGribar/Callsign`).

[0.1.0]: https://github.com/EvanGribar/Callsign/releases/tag/v0.1.0
