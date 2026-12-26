# Failure sites: registry design

**In short:** Failure sites that a person or agent marks explicitly are stored in the registry as an optional
`type` field on each entry (absent for errors, `"failure-site"` for the new kind), and a
registry only moves to `schemaVersion` 2 once it contains a failure site. This page records why we
chose that over reusing the `kind` field with a reserved prefix like `@failure/`. The registry field and lazy version
bump are implemented for explicit marks (see [failure annotations](failure-annotations.md));
`scan --failures` itself stays report only.

## The two options

1. **Prefix.** Keep the registry format as is and store failure sites with `kind: "@failure/swallowed-catch"`.
2. **Field.** Add an optional `type` to each registry entry, and bump `schemaVersion` to 2 when a
   registry holds one.

## What we measured

Using the current CLI on a one-error project:

- A registry entry with an unknown field is refused: `Registry failed validation; errors.APP-…:
  Unrecognized key: "type"`. The registry entry schema is strict, and has been in every release.
  So an older CLI **stops** on a registry with a new field. It loses nothing, and fails closed.
- A registry entry whose `kind` is `@failure/swallowed-catch` is accepted by the same CLI. But it
  is not an error location in source, so `check` reports `registry-out-of-date` and `generate`
  would **retire** the code. An older CLI would silently retire real identities.

## Decision

Use the field, with a lazy version bump.

- Registries that contain only errors stay `schemaVersion` 1 and byte-identical. Nobody who does
  not use failure sites changes anything.
- The first failure site makes the CLI write `schemaVersion` 2. A registry that is version 2 stays
  version 2 for good, even after every failure site in it is retired: it is never downgraded, and
  retired failure identities are kept like retired error codes, so history is never lost. Older CLIs already answer that with
  "written by a newer Callsign: upgrade" (`versionProblem`), the documented failure mode, instead of
  a confusing validation error or silent retirement.
- `kind` keeps meaning "error class name", and `message` keeps meaning "static message". A failure
  site gets `type: "failure-site"`, `kind: "annotation"` and, as `message`, the label written in its
  `// callsign:failure` comment, so the existing identity matching (kind plus symbol plus message)
  can tell two sites in one function apart. Entries for errors have no `type` at all: the schema
  accepts only `"failure-site"`, never `"error"`.
- Release manifests, `diff`, `recover` and `check --base` read the same `type` field (baselines
  store only `{ file, symbol, expression }` for ambiguous error locations under `version` 1 and do
  not carry `type`). Each carries a schema update, a spec section and a compatibility record.

Why not the prefix: it is smaller today, but it puts a second meaning into `kind` that every
future reader must remember, and it fails open with older CLIs. The field costs one version bump
that only the projects using the feature ever see.

## Not decided here

How a site is marked: a `// callsign:failure` comment, see [failure annotations](failure-annotations.md).
Release manifests already represent failure sites with `type: "failure-site"` under `schemaVersion` 2.

## Decision: `check` does not gate on unmarked candidates

`callsign check` never fails because of a failure that nobody marked, and 1.0 has no option to make
it do so. `scan --failures` stays an advisory report.

- **The report is not accurate enough to block a merge.** In the last independent measurement, 26 of
  43 catch-block candidates (60.5%) were real failures and 35% of the real ones were not reported
  ([how accurate it is](failure-candidates.md#how-accurate-it-is)). Confidence levels do not
  predict which are real either. A gate would mostly teach people to silence it.
- **Everything `check` fails on today can be proven from the source** or was opted into for error
  locations. A heuristic would be the first exception.
- **Adding it later breaks nobody.** An opt-in setting is a new configuration option, which a minor
  release may add. Removing a gate that turned out noisy would need a major version.

What would reopen this: a new, untouched set of labeled sites on which at least 9 in 10 candidates are
real. Marking a failure explicitly already gives it a code that `check` protects.
