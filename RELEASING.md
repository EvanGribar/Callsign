# Releasing

Both packages (`@resolve-errors/cli` and `@resolve-errors/runtime`) share one version and are
released together. Nothing is published yet: the package names are provisional until the
permanent name is chosen.

## Before the first release

1. Choose the permanent name and rename the packages if it changes.
2. Create the npm organization for the scope (free for public packages).
3. Publish 0.1.0 once by hand, from a clean checkout of `main`:

   ```bash
   pnpm install --frozen-lockfile && pnpm typecheck && pnpm test
   cd packages/runtime && npm publish --access public && cd ../..
   cd packages/cli && npm publish --access public
   ```

4. On npmjs.com, add this repository as a trusted publisher for each package
   (workflow `publish.yml`, environment `npm`).
5. Remove the `if: false` line from `.github/workflows/publish.yml`.

## Every release after that

1. Bump `version` in `packages/cli/package.json` and `packages/runtime/package.json`.
2. Move the `Unreleased` notes in `CHANGELOG.md` under the new version and date.
3. Merge to `main`, then publish a GitHub release tagged `vX.Y.Z`. The Publish workflow checks the
   tag against both versions, runs the tests and publishes with provenance.

Check what will be published at any time with `npm pack --dry-run` in a package directory.
