# Error-code maintenance benchmark

**In short:** this benchmark replays a scripted year of ordinary development on a small API (new
errors, copy-paste, file renames, moved and renamed functions, reworded messages, a deleted error
that later comes back, two people working in parallel, and three releases) and compares Callsign
with hand-written unique error codes. It counts the hand edits each approach needs and the
mistakes that are left behind. It runs the real Callsign CLI, uses no AI model and no network, and
gives the same numbers every time.

**Result:** keeping every code correct by hand took 25 manual edits over the history. Callsign
needed none, whether the developer reads its warnings or only does what CI asks. A team with
hand-written codes and a reasonable homemade lint still did 18 edits and ended with 7 out-of-date
catalog entries, one code that now points at a different error than it did in release 1.0.0, and
one code that changed. Callsign's remaining weak spots: copy-pasted code fails CI until someone runs
a fix command, errors it cannot analyze are still only reported as warnings, and its registry can
still hit a merge conflict (about 5% of the time at 32 entries), which `callsign generate` now
resolves with no hand edit.

## Audit scope

All profiles start with the same 32 coded locations and matching catalog or registry.
Initial adoption, writing the checker, CI configuration and training are excluded.
The [fixture](../fixture), [event script](lib/scenario.mjs) and [responses](lib/profiles.mjs)
describe the three releases and eleven intervening changes. The same identity map scores
every profile. Repairs can use knowledge of which function was copied, so this measures a
scripted response under favorable conditions. It does not measure developer time.

The two Callsign profiles each ran 28 maintenance commands, rewrote six source files
(counting repeated writes across commands) and needed a duplicate fix after one initial
CI failure. Registry and manifest writes are separate from generated source files.
Registry CI ran 21 checks and initially flagged eight events. Basic lint ran 20 checks
and flagged four. The branch event counts checks from both branches but reports the
initial failure on main after merge. The raw steps distinguish commands, manual actions,
generated source files, branch checks and final check status. Release lookups and
manifest creation are outside the command totals.

Registry CI reserves retired names and checks current metadata. Its repair step uses
the careful developer policy. An incorrect catalog edit that also rewrites history
could defeat this check. The fixture exercises no such change. A duplicate is one
shared code per release, even when more than two locations share it. Reuse follows
a code across observed events, including changes between releases. The lint profile's
one code change is distinct from a shipped duplicate. The unchecked profile ships
four duplicate code/release pairs.

## Results

<!-- maintenance:summary:start -->
| Approach | Manual edits | Drift at 1.2.0 | Uncoded errors shipped | Duplicate codes shipped | Codes that changed | Codes reused | Old codes that mislead today |
|---|---:|---:|---:|---:|---:|---:|---:|
| Callsign, CI-driven | 0 | 0 | 0 | 0 | 0 | 0 | 0 of 103 |
| Callsign, careful | 0 | 0 | 0 | 0 | 0 | 0 | 0 of 103 |
| Hand-written, careful | 25 | 0 | 0 | 0 | 0 | 0 | 0 of 103 |
| Hand-written + registry CI | 25 | 0 | 0 | 0 | 0 | 0 | 0 of 103 |
| Hand-written + homemade lint, CI-driven | 18 | **7** (7 stale entries) | 0 | 0 | 1 | 1 | 1 of 103 |
| Hand-written, no checks | 11 | **11** (3 duplicate codes, 8 stale entries) | 0 | 4 | 0 | 1 | 10 of 103 |
<!-- maintenance:summary:end -->

The full tables (per event, CI output, merges, old-release lookups) are in
[results/report.md](results/report.md); raw data in [results/results.json](results/results.json).
Both are generated; do not edit them by hand.

### How to read the columns

| Column | Meaning |
|---|---|
| Manual edits | Hand edits over the whole history: each code written or renamed by hand, catalog or registry entry added, updated or removed, conflicted file resolved, or line of code restructured. Running a command is not an edit. |
| Drift at 1.2.0 | Problems present in the project at the last release (below) |
| Uncoded errors shipped | Error locations with no code, summed over the three releases |
| Duplicate codes shipped | Codes used at more than one location, summed over the three releases |
| Codes that changed | A location that had its own code and later got a different one. Anything that recorded the old code (tickets, logs, docs) no longer matches. |
| Codes reused | A code that named one error and later names a different one |
| Old codes that mislead today | Every code shipped in each release, looked up in today's project: how many point at a different error or at more than one place |

Kinds of drift:

| Kind | Meaning |
|---|---|
| uncoded | An error location with no code |
| duplicate | One code at two or more locations |
| missing | A code in source with no registry or catalog entry |
| stale | An entry whose file, function or message no longer matches the source, or that is not marked active |
| orphaned | An active entry whose code is no longer in source |

## What it compares

Six profiles: two approaches, each with a model of how carefully the developer works. Each
profile receives exactly the same code changes and then reacts in its own way. Anything a profile
does not fix stays in the project and is measured.

| Profile | What the developer does |
|---|---|
| **Callsign, CI-driven** | Runs `callsign generate` after each change, as the agent skill says, then fixes only what `callsign check` reports in CI, following its fix hints (for a duplicate: `generate --fix-duplicates`, and a hand edit only if that can't decide). |
| **Callsign, careful** | The same, and also acts on the `ambiguous` list that `generate` prints. `check` does not fail on those. |
| **Hand-written, careful** | Unique hand-written codes (`coded(new Error("Order not found"), "ORDER_NOT_FOUND")`) and a hand-kept catalog, `error-codes.json`, with the same fields as Callsign's registry. Every code and catalog entry is kept perfectly up to date, retired codes are kept and never reused. This profile has no drift by definition; it measures the work. |
| **Hand-written + registry CI** | Reserves retired names and checks every active catalog entry against the fixture source reader, including file, function and message. On failure a careful developer repairs the catalog and source, then reruns CI. |
| **Hand-written + homemade lint, CI-driven** | Writes a code for each new `throw` (named from its message) and adds a catalog entry, then fixes only what [`baseline/check-error-codes.mjs`](baseline/check-error-codes.mjs) reports in CI. |
| **Hand-written, no checks** | Writes a code and a catalog entry for each new `throw`, out of habit. Nothing checks anything else. |

The homemade lint is meant to be a fair baseline, the script a team would actually write: every
`throw` has a code, no code is used twice, every code has a catalog entry and every active catalog
entry is still used. It does not parse code, so it does not compare the catalog's file, function
or message with the source.

The hand-written codes are the same ones the former agent pilot's group B2 uses (`USER_NOT_FOUND`,
derived from the message), on the same fixture.

## The scripted history

The project is the shared [fixture](../fixture): an order and payment API with 14 source
files and 32 error locations. Both forms of it start identical except for how errors are coded.

| Step | What happens |
|---|---|
| R1 | Release 1.0.0 |
| E01 | A new error: `applyCoupon` gains `throw new Error("Coupon code too long")` |
| E02 | `getUser` is copy-pasted into a new `getUserByEmail`, code and all |
| E03 | `src/payments.ts` is renamed `src/billing.ts` (4 errors) |
| E04 | `refundCharge` moves to `src/orders.ts` |
| E05 | `requireRole` is renamed `assertRole` |
| E06 | Two messages are reworded |
| E07 | The "Order total mismatch" check in `checkout` is deleted |
| R2 | Release 1.1.0 |
| E08 | Alice and Bob each add `throw new Error("Unknown SKU")` on separate branches from the same commit; both branches pass CI; Alice merges, then Bob |
| E09 | A different check in `refundOrder` uses the wording "Order total mismatch", the same as the error deleted in E07 |
| E10 | A new `src/problems.ts` exports `problems = { notShippable }`, and `quoteShipping` throws `problems.notShippable(region)` |
| E11 | The deletion from E07 is reverted, restoring the original check and its code |
| R3 | Release 1.2.0 |

At each release, the Callsign profiles run `callsign manifest --release <version> --out
.callsign/manifests/<version>.json`, and every profile tags the commit.

## How it measures

- **Ground truth is independent.** Each event also updates a list of the error locations that should
  exist afterwards (file, function, message). Results are measured against that list by the
  benchmark's own scanner, which reads `identify(...)` and `coded(...)` alike. A test checks that this
  scanner agrees exactly with `callsign scan` on the fixture. Nothing asks Callsign or the lint
  whether things are fine.
- **Real tools.** The Callsign profiles run the built CLI from `packages/cli` (`generate`, `check`,
  `manifest`). Merges are real `git merge`s; conflicts are whatever git reports.
- **Reproducible.** Callsign's codes are random. The benchmark preloads
  [`lib/seeded-ids.mjs`](lib/seeded-ids.mjs) into each CLI process, which replaces
  `crypto.randomBytes` with a seeded generator and changes nothing else. Every run therefore gives
  the same codes, merges and numbers, and CI can fail when they change.
- **Old-release lookups.** For each release, every code it shipped is looked up two ways: in that
  release's own data (Callsign's manifest line, checked against the tagged source; for hand-written
  codes, `git grep` in the release tag), and in today's project.
- **Merge conflict odds.** Whether Callsign's registry conflicts when two branches add codes depends
  on where random codes sort, so one scripted merge says little. The report also estimates the rate
  with 300 simulated merges per registry size, using Callsign's own registry serializer and
  `git merge-file`.

## What the results say

**Where Callsign helps.**

- **Less hand work.** Keeping hand-written codes and a catalog fully correct took 25 edits. 10 of them
  were updates the developer had to remember because a file, function or message changed (E03 to
  E07, E11), which no simple check reminds them of. Callsign updated all of that itself.
- **Nothing goes stale quietly.** With the homemade lint, every CI run passed while 7 catalog entries
  drifted out of date. `callsign check` fails when the registry and the source disagree, and
  `generate` fixes it.
- **Codes are never reused.** Names derived from messages collide. In E09 the natural name for a new
  error was `ORDER_TOTAL_MISMATCH`, the name of the error deleted in E07. The lint had already made
  the developer delete that catalog entry, so nothing stopped the reuse, and a ticket quoting
  `ORDER_TOTAL_MISMATCH` from release 1.0.0 now points at the wrong check. When E11 restored the
  original check, the lint flagged a duplicate and the developer renamed the code on the original
  check, so its code changed too. Callsign keeps retired codes forever and its codes are random, so
  the revert simply reactivated the old code.
- **Parallel work.** Alice and Bob both chose `UNKNOWN_SKU`. Both branches passed the lint, the
  catalog conflicted on merge, and the duplicate only appeared on main. With Callsign the two random
  codes could not collide.
- **Releases.** `callsign manifest` refuses to run while `check` fails, so a release cannot ship a
  duplicate or unregistered code. Without checks, release 1.2.0 shipped 3 duplicated codes.

**Where Callsign is weak, or no better.**

- **Copy-paste fails CI first.** After E02, plain `generate` left the copied code alone and `check`
  failed with a duplicate. Its fix hint, `generate --fix-duplicates`, kept the code on `getUser`
  (the location the registry already knew) and gave the copy a new one, with no hand edit. It only
  decides when the registry singles out the original; two identical copies in the same function
  still need a person to remove one `identify(...)`. This scenario doesn't exercise that case.
- **Errors it can't analyze are only warnings.** In E10, `quoteShipping` throws
  `problems.notShippable(region)` through an object of helpers. Earlier versions could not follow
  member expressions, so the CI-driven profile shipped release 1.2.0 with an uncoded error. Callsign
  now follows `obj.fn()` and `new obj.X()` through `const` object literals, namespace imports and
  static class methods, so E10 gets a code like any factory call. Anything it still cannot prove
  (helpers from a package, objects that are modified, computed access) is listed as ambiguous and
  does not fail `check`. The homemade lint, which only looks for `throw`, would flag those.
- **Merge conflicts in the registry.** Two branches that each add a code conflict in
  `.callsign/errors.json` when the new codes sort next to each other: about 5% of the time with 32
  entries, under 1% with 100 or more. With this benchmark's seed they did not. `callsign check`
  reports the conflict with the fix `callsign generate`, which keeps the codes from both sides and
  rebuilds the registry from the merged source, so it costs a command, not an edit. The simulation
  checks this on every conflict it produces.
- **Lookups in old releases are no better than git.** Every approach found every shipped code in the
  right place in its own release, except where a release shipped duplicates. `git grep` in a
  release tag works for hand-written unique codes too. The manifest's value is that it does not
  need the source history, records the line, and `callsign inspect <code> --manifest <version>`
  shows the old and current location together.
- **It costs tool runs.** About two CLI runs per change (`generate`, then `check` in CI), each a
  fraction of a second on this project.
- **Codes are opaque.** `SHOP-5594D068` says nothing to a person; `USER_NOT_FOUND` does. This
  benchmark does not measure that.

## Limits of this benchmark

- **The developer models are assumptions.** Real people are somewhere between "careful" and "no
  checks", and an agent following the Callsign skill behaves like the CI-driven profile. The
  profiles are written down in [`lib/profiles.mjs`](lib/profiles.mjs) so they can be argued with.
- **The catalog stores locations.** The hand-kept catalog records file, function and message because
  Callsign's registry does, which is what makes the "stale" drift possible. A team whose catalog
  records only code and description would see no stale entries, and would rely on `grep` to find
  code. The other findings (work for new and copied errors, reuse, parallel collisions) do not
  depend on this.
- **One small project, one history.** 32 errors and 11 events. The counts scale with how often
  files, functions and messages change in a real codebase, which this does not measure.
- **Scripted, not observed.** The events are typical, not sampled from real repositories, and this
  is not a user study.

## Running it

```bash
pnpm bench:maintenance            # build, run, print the summary table
pnpm bench:maintenance --write    # also update results/ and the summary above
pnpm bench:maintenance:check      # harness tests, then fail if results/ or this README are out of date (CI)
node benchmark/maintenance/run.mjs --keep   # keep each profile's project (paths printed) to inspect
```

It takes about 20 seconds. The CI job `maintenance-benchmark` runs the check, so a change to the
CLI that moves any number has to come with updated, reviewed results.

## Files

| Path | What it is |
|---|---|
| `run.mjs` | Entry point |
| `lib/scenario.mjs` | The scripted events and the ground truth |
| `lib/profiles.mjs` | What each profile does in response to a change |
| `lib/measure.mjs` | Drift, stability and reuse measurement |
| `lib/run-scenario.mjs` | Runs one profile through the history: branches, merges, releases, lookups |
| `lib/merge-odds.mjs` | Registry merge conflict estimate |
| `lib/seeded-ids.mjs` | Makes Callsign's random codes reproducible (benchmark only) |
| `lib/workspace.mjs` | Project setup, git, text edits and the independent scanner |
| `baseline/check-error-codes.mjs` | The homemade lint used by the hand-written baseline |
| `test/` | Harness tests |
| `results/` | Generated results |
