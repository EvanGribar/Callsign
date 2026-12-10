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

`labels.json` holds 397 sites with a label each: `failure-site`, `expected-outcome`, `not-silent`
(the failure is handled properly) or `unclear`. The rubric is `RUBRIC.md`.

- **Who labeled.** Independent model labelers (fresh agents, ten in total) read about 35 lines of
  code around each site and the rubric. They were never shown the detector's output, the other
  labels, or each other's work. These are not human labels. Spot check before relying on a number.
- **Sets.** `tuning` (217 sites) was used to find mistakes in the first version of the rules.
  `holdout` (180 sites) was sampled after the last rule change and not used to change any rule.
  Report precision from `holdout`.
- **Sampling.** Reported sites were drawn from each (classification, confidence, pattern)
  stratum, plus 80 catch blocks the detector did not report, per set, to measure what it misses.
  The strata are not proportional to the population, so figures in `results.json` are over the
  labeled sites, not estimates for a whole repository.
- **Matching.** A label matches the detector's current site at the same `file:line`. A labeled site
  the detector no longer reports counts as "not reported".

## Results (Dec 10, 2026)

See `results/results.json`. Hold-out set: candidate precision 0.50 (21 of 42), expected-outcome
precision 0.87, 12 of 36 labeled swallowed failures not reported. Per pattern: 5xx 4 of 4,
catch blocks 17 of 35, failed HTTP requests 0 of 3.

When you change the detector, run `--write`, compare the hold-out numbers, and describe the change
in the PR. A rule tuned against the `tuning` set is not evidence; draw a new hold-out sample for a
claim.
