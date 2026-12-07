# Releasing

Both packages (`@callsign/cli` and `@callsign/runtime`) share one version and are
released together. Nothing is published yet.

## Before the first release

1. Create the free `callsign` organization on npmjs.com (Add Organization, Unlimited public
   packages plan) so you can publish under the `@callsign` scope.
2. Publish 0.1.0 once by hand, from a clean checkout of `main`:

   ```bash
   pnpm install --frozen-lockfile && pnpm typecheck && pnpm test
   cd packages/runtime && npm publish --access public && cd ../..
   cd packages/cli && npm publish --access public
   ```

3. On npmjs.com, add this repository as a trusted publisher for each package
   (workflow `publish.yml`, environment `npm`).
4. Remove the `if: false` line from `.github/workflows/publish.yml`.

## Every release after that

1. Bump `version` in `packages/cli/package.json` and `packages/runtime/package.json`.
2. Move the `Unreleased` notes in `CHANGELOG.md` under the new version and date.
3. Merge to `main`, then publish a GitHub release tagged `vX.Y.Z`. The Publish workflow checks the
   tag against both versions, runs the tests and publishes with provenance.

Check what will be published at any time with `npm pack --dry-run` in a package directory.
