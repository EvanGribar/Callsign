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
  These are not human labels. Set `human` is 48 sites from the fresh hold-out labeled by a person
  (the maintainer); `human-review-sample.json` lists them.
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

### Human labels disagree with the model labels

On the 48 `human` sites the two sets agree exactly on 18 (38%), and on "is it a failure site or not"
on 28 (58%). The person called 26 of 48 failure sites (54%); the model labelers called 17. The
differences are systematic: the person counts a catch that rethrows a wrapped error or shows the
user a specific error as a failure site (the model rubric called those `not-silent`), and was less
willing to call a parse or storage probe an expected outcome.

Detector results against the human labels (n is small):

| Detector says | Human says failure site | Expected | Handled | Unclear | n |
| --- | --- | --- | --- | --- | --- |
| failure candidate | 14 | 1 | 3 | 2 | 20 |
| expected outcome | 3 | 3 | 4 | 4 | 14 |
| not reported | 9 | 2 | 3 | 0 | 14 |

Against these labels, candidate precision is 70% (14 of 20), but only 3 of 14 reported expected
outcomes were expected (21%), and 9 of 14 unreported catch blocks were failure sites. Model-label
precision figures above therefore overstate how well the "expected outcome" bucket and the
unreported set match the maintainer's view, and a person's definition of failure site is wider than
the model rubric's. n=48 and one labeler: indicative, not statistical.

When you change the detector, run `--write`, compare the numbers, and describe the change in the PR.
A rule tuned against a set is not evidence on that set.
