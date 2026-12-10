# Failure candidate benchmark

Measures `callsign scan --failures` against code from real open-source apps. On demand, not in
per-PR CI (it clones five repositories):

```bash
pnpm bench:failures                   # run and print
pnpm bench:failures --write           # also write results/results.json
pnpm bench:failures --check           # fail if results differ from the committed ones
pnpm bench:failures --only dub
```

Repositories are pinned by commit in `repos.json`: Outline, Immich (server), Dub (web), Excalidraw,
Vercel Commerce, and the maintainer's personal website (scanned, not labeled).

## Labels

`labels.json` holds the labeled sites: `failure-site`, `expected-outcome`, `not-silent` (the failure
is handled properly) or `unclear`. The rubric is `RUBRIC.md`.

- **Who labeled.** Independent model labelers (fresh agents) read about 35 lines of code around each
  site and the rubric. They never saw the detector's output, other labels, or each other's work.
  These are not human labels. A human-reviewed subset (`human-review-sample.json`, 48 sites from the
  fresh hold-out) is being collected and will be added as set `human`.
- **Sets.** `tuning` (217 sites, drawn from the first detector) and `tuning-2` (180 sites, first
  hold-out) were used to find mistakes, so they are tuning data. `holdout` (172 sites) was drawn
  after the last rule change. Report precision from `holdout` only, and draw a new one with
  `sample.mjs` after the next rule change.
- **Sampling.** `sample.mjs --seed N --out dir` draws sites never labeled before: up to 40 per
  (classification, pattern, confidence) stratum for candidates, up to 20 for expected outcomes, plus
  a number of catch blocks the detector did not report, to measure what it misses. The strata are
  not proportional to the population, so figures in `results.json` are over labeled sites, not
  estimates for a whole repository. 5xx responses and failed HTTP requests were exhausted by the
  earlier samples, so the fresh hold-out has none.
- **Matching.** A label matches the detector's current site at the same `file:line`. A labeled site
  the detector no longer reports counts as "not reported".
- **Scope.** Each repository is scanned with Callsign's default configuration (every source file,
  tests excluded) at a pinned commit, from a sparse checkout of the folders in `repos.json`.

## Results (Dec 10, 2026)

See `results/results.json`, which has the confusion matrix per set and precision by pattern and by
confidence. Fresh hold-out: catch-block candidate precision 0.60 (25 of 42; medium 25 of 40, high 0
of 2), expected-outcome precision 0.87 (52 of 60), 7 of 70 unreported catch blocks were swallowed
failures. Earlier sets under the current rules: 5xx responses 8 of 11 real, failed HTTP requests 1
of 4.

When you change the detector, run `--write`, compare the numbers, and describe the change in the PR.
A rule tuned against a set is not evidence on that set.
