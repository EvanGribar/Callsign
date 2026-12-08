# Changelog

All notable changes to Callsign are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/). Both packages share one version number.

## [Unreleased]

### Added

- Release workflow that builds, verifies and attaches the package tarballs to a GitHub release.
- CI check that the Next.js demo installs from tarball URLs with npm and pnpm, including the
  lockfile, a clean install from it and a production build.
- Claude Code plugin marketplace (`.claude-plugin/marketplace.json`), Codex plugin marketplace
  (`.agents/plugins/marketplace.json`) and the shared `callsign` plugin in `plugins/callsign`.
- `callsign-setup` agent skill: install Callsign from GitHub Releases, configure and upgrade it.
  Both skills install through skills.sh (`npx skills add EvanGribar/Callsign`).
- Custom error classes: `throw new X(...)` where `X` extends a built-in error, declared locally
  or imported from scanned files (relative imports, aliases, re-exports, barrels, default
  exports and CommonJS).
- Error factories: `throw f(...)` where every `return` of `f` creates an error.
- Promise rejections: `Promise.reject(<error>)` and `reject(<error>)` in Promise executors.
- `Error(...)` called without `new`.
- Ambiguous locations (package imports, path aliases, member expressions, unproven classes or
  factories) are reported by `scan` and `generate` under `ambiguous` with a reason, and never
  transformed.

### Changed

- Distribution: Callsign ships through GitHub Releases (package tarballs with `SHA256SUMS`) and
  coding agent plugins instead of the npm registry. The npm publish workflow is removed.
- The registry `kind` of an identified custom error is now its class name (it was `null`).
  Run `callsign generate` after upgrading to refresh existing entries.

## [0.1.0] - Unreleased

First public release.

### Added

- `@callsign/cli`: Babel-based scanner, line-independent registry (`.callsign/errors.json`)
  and the `callsign` command with `init`, `scan`, `generate`, `check`, `inspect`, `list`
  and `manifest`. Every command supports `--json`.
- `@callsign/runtime`: dependency-free `identify()`, `getErrorCode()`, `findErrorCode()`,
  `isIdentified()` and `createIncidentId()`, for ES modules and CommonJS.
- `@callsign/runtime/http`: RFC 9457 problem details responses.
- `@callsign/runtime/next`: Next.js App Router helpers (`withCallsign`,
  `withExposedErrorCode`, `parseErrorDigest`, `createOnRequestError`).
- Agent skill (`skills/callsign/SKILL.md`) for investigating and registering errors.
- Next.js demo app with an end-to-end test against a production build.

[Unreleased]: https://github.com/EvanGribar/Callsign/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/EvanGribar/Callsign/releases/tag/v0.1.0
