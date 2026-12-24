# Failure detection audit

Run `pnpm build` and `node benchmark/failures/quality.mjs` to check the
[per-site predictions and scores](results/quality.json). The command fetches pinned
sources on first use. Scoring uses local rules. Pass a cache path and optionally
`--write` to refresh results after review.

## Denominators

The [rubric](RUBRIC.md) distinguishes actionable failures, ordinary outcomes,
already handled errors and unclear evidence. Score each class separately.
A candidate hit means a primary candidate labeled failure-site. An expected hit
means an expected prediction labeled expected-outcome. All other labels, including
unclear, count against precision. A positive label in any other column, including
secondary and unreported, counts against recall. Match by repo, file and line,
using the last detection if several share that line. These are site samples with
unequal inclusion probabilities. Recall describes only these labels. The archive
has no population-wide ground truth.

| Set | n | Candidate TP / FP / FN | Precision / recall | Expected TP / FP / FN | Precision / recall |
|---|---:|---:|---:|---:|---:|
| tuning | 217 | 25 / 15 / 23 | 62.5% / 52.1% | 60 / 15 / 21 | 80.0% / 74.1% |
| tuning-2 | 180 | 22 / 16 / 14 | 57.9% / 61.1% | 54 / 8 / 16 | 87.1% / 77.1% |
| holdout | 172 | 28 / 16 / 12 | 63.6% / 70.0% | 53 / 6 / 20 | 89.8% / 72.6% |
| human | 48 | 14 / 7 / 12 | 66.7% / 53.8% | 2 / 11 / 4 | 15.4% / 33.3% |
| calibration | 14 | 3 / 4 / 0 | 42.9% / 100% | 3 / 0 / 4 | 100% / 42.9% |
| fresh | 14 | 3 / 5 / 0 | 37.5% / 100% | 1 / 1 / 4 | 50.0% / 20.0% |

The JSON arrays give estimate, lower and upper 95% Wilson bounds. They illustrate
small sample uncertainty without correcting for stratification or file clustering.
The fresh candidate recall interval spans 43.8% to 100% with only three positives.

## Review findings

The [original sets](README.md#labels) use model labels except for the maintainer's
48 overlapping holdout judgments. All 13 expected predictions in that subset have
matching locations. Model reviewers called all 13 expected. The maintainer called two
expected, three actionable, four already handled and four unclear. Even excluding
unclear judgments gives only 2/9. Disagreement on the meaning of a failure drives
this gap. The one human review cannot establish detector accuracy.

Three rule errors found here were fixed on December 24: Dub's Bitly import utility (line 145, a
URL parse that skips bad input, was a candidate), its Shopify webhook route (line 126, logs and
returns a fallback, was not) and its link-click webhook sender (line 274, loses a send failure behind
a false return, was not). Those sites are in `holdout`, so its row above is no longer independent;
before the fix it read 26 / 17 / 14 (60.5% / 65.0%). A fallback alone still cannot establish intent.
See the source paths and rationales in [labels.json](labels.json).

## New catch review

[New labels](review.json) were assigned by a single coding assistant from source
excerpts before pairing each with its prediction. No additional model runs occur
in scoring. The first ten and next ten shuffled excerpts from sample.mjs with
`--seed 141 --parts 1 --unreported 8` form the two groups. The old corpus had
no remaining high-confidence primary catches, so the review also includes the
first four medium and first four high primary catches from the pinned Next.js
source scan in [compat](../compat/repos.json). These were split two per tier
per group after labeling. Tier sampling was deliberate. Sites are disjoint,
but projects and sometimes files overlap. The fresh set was never used for tuning.

| Primary catch tier | Calibration hits / reported (95% interval) | Fresh hits / reported (95% interval) |
|---|---:|---:|
| High | 0/2 (0?66%) | 0/2 (0?66%) |
| Medium | 3/5 (23?88%) | 3/6 (19?81%) |

Optional package-manager probes and server restart polling account for the high
tier misses. Two examples per split cannot justify a threshold change. Keep
explicit human or agent review before applying any inferred annotation.
