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
  These are not human labels. Set `human` is 48 sites from the fresh hold-out labeled by the
  maintainer, who is not a software engineer and says the code was hard to judge. Treat it as
  **low-confidence opinion, not ground truth**: it is kept for transparency, never used to tune
  rules or to report precision. `human-review-sample.json` lists the sites.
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

Surfaced failures (wrapped and rethrown, reported, shown to the user) are `secondary` candidates and
get their own column, `secondary`, in the confusion tables. Candidate precision counts primary
(swallowed) candidates only, so it stays comparable with earlier figures. Labels predate the
secondary tier; no precision claim is made for it. The tier has not been measured on a fresh hold-out.

## Results (Dec 24, 2026)

See `results/results.json`, which has the confusion matrix per set and precision by pattern and by
confidence. See [the quality audit](QUALITY.md) for confusion counts, recall, uncertainty,
the separate new catch review and disagreement on the human subset. The original holdout
has 28 true positives among 44 primary candidates and 53 matches among 59 expected outcomes.
Six of 58 unreported sites were labeled failures.

On December 24 two rules were written from holdout sites (issues 319 and 320), so `holdout` is now
tuning data for them. Before that change it read 26 of 43, 52 of 59 and 7 of 59; those are the last
independent figures. Draw and label a new hold-out before claiming precision.

### The `human` set is low-confidence

The maintainer labeled 48 sites by hand and says they are not very technical, so these labels are
weak evidence. They are kept as a clearly caveated set and are **not** ground truth. They must not
drive rule changes or a stricter expected-outcome filter, and no precision claim rests on them.

What they do show, as an observation to test later with an engineer-labeled sample: on the 48 sites
the human and model labels agree exactly on 18 (38%), and on "is it a failure site or not" on 28
(58%). The labeler counted a catch that rethrows a wrapped error, or shows the user a specific
error, as a failure site; the model rubric called those `not-silent`. That wider view is the reason
for the separate lower-priority tier of surfaced failures. n=48, one labeler.

When you change the detector, run `--write`, compare the numbers, and describe the change in the PR.
A rule tuned against a set is not evidence on that set.
