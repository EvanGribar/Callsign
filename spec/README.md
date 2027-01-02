# Callsign spec files

The specification itself is [docs/spec.md](../docs/spec.md). This folder holds its machine-readable parts.

- `schemas/`: JSON Schema (2020-12) for `callsign.config.json` (`config.schema.json`), the
  registry, release manifest, baseline, `inspect --json` result, `check --json` result,
  `diff --json` result, `exposure --json` result and RFC 9457 problem details with a Callsign
  `code`. The `inspect` schema covers the current definition, a release lookup and the error
  envelope; the `check`, `diff` and `exposure` schemas also describe the workspace envelope
  printed at a workspace root (`workspaces`: one result per project). `config.schema.json` is
  published at
  `https://raw.githubusercontent.com/EvanGribar/Callsign/main/spec/schemas/config.schema.json`
  and bundled in `@callsign-dev/cli` as `@callsign-dev/cli/config.schema.json`.
- `conformance/valid/` and `conformance/invalid/`: example documents. File names start with the
  schema they belong to. Valid ones must pass, invalid ones must fail.
- `conformance/identifiers.json`: identifier syntax vectors.
- `conformance/runtime-contract.json`: shared runtime contract vectors verified across JavaScript
  and all six native runtimes by `scripts/runtime-conformance.mjs`.

`packages/cli/test/spec.test.ts` runs all of it in CI, and also validates what the reference
implementation really writes and prints against the schemas.
