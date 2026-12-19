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
| holdout | 172 | 26 / 17 / 14 | 60.5% / 65.0% | 52 / 7 / 21 | 88.1% / 71.2% |
| human | 48 | 14 / 6 / 12 | 70.0% / 53.8% | 3 / 11 / 3 | 21.4% / 50.0% |
| calibration | 14 | 3 / 4 / 0 | 42.9% / 100% | 3 / 0 / 4 | 100% / 42.9% |
| fresh | 14 | 3 / 5 / 0 | 37.5% / 100% | 1 / 1 / 4 | 50.0% / 20.0% |

The JSON arrays give estimate, lower and upper 95% Wilson bounds. They illustrate
small sample uncertainty without correcting for stratification or file clustering.
The fresh candidate recall interval spans 43.8% to 100% with only three positives.

## Review findings

The [original sets](README.md#labels) use model labels except for the maintainer's
48 overlapping holdout judgments. All 14 expected predictions in that subset have
matching locations. Model reviewers called 13 expected. The maintainer called three
expected, three actionable, four already handled and four unclear. Even excluding
unclear judgments gives only 3/10. Disagreement on the meaning of a failure drives
this gap. The one human review cannot establish detector accuracy.

There are also rule errors. In Dub, the Bitly import utility at line 145 treats
invalid URLs as skippable inputs, yet detection flags a candidate. Shopify's
webhook route at line 126 logs a failure and returns a fallback without a candidate.
The link-click webhook sender at line 274 loses a send failure behind a false
return that looks like normal control flow. See the source paths and rationales in
[labels.json](labels.json). A fallback alone cannot establish intent.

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
