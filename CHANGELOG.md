# Changelog

All notable changes to Resolve are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/). Both packages share one version number.

## [Unreleased]

## [0.1.0] - Unreleased

First public release.

### Added

- `@resolve-errors/cli`: Babel-based scanner, line-independent registry (`.resolve/errors.json`)
  and the `resolve-errors` command with `init`, `scan`, `generate`, `check`, `inspect`, `list`
  and `manifest`. Every command supports `--json`.
- `@resolve-errors/runtime`: dependency-free `identify()`, `getErrorCode()`, `findErrorCode()`,
  `isIdentified()` and `createIncidentId()`, for ES modules and CommonJS.
- `@resolve-errors/runtime/http`: RFC 9457 problem details responses.
- `@resolve-errors/runtime/next`: Next.js App Router helpers (`withResolve`,
  `withExposedErrorCode`, `parseErrorDigest`, `createOnRequestError`).
- Agent skill (`skills/resolve/SKILL.md`) for investigating and registering errors.
- Next.js demo app with an end-to-end test against a production build.

[Unreleased]: https://github.com/EvanGribar/Resolve/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/EvanGribar/Resolve/releases/tag/v0.1.0
