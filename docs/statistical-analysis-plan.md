# Statistical Analysis Plan — Primary RQ1/RQ2

This readable copy summarizes the analysis plan preserved in `records/protocol-freeze/primary-statistical-plan-at-freeze.md`. The original source is retained byte-for-byte for provenance.

## Analysis population and unit

One planned trial is the experimental unit. All 120 trials remain in trial-flow accounting. No outcome-based exclusion is allowed. O4/O5 are retained as non-adjudicable protocol outcomes; O3 is separately reported.

## Outcomes

- Replay-state preservation: O1 among adjudicable O1/O2 trials.
- Replay security violation: O2; report incidence over planned N and secondarily over O1+O2.
- O3/O4/O5: report separately; do not silently drop or relabel.
- Operational measures: actual ACK-to-fault interval, deviation from ±10 ms tolerance, fault-completion time, recovery duration, cleanup status.

## Descriptive reporting

For each durability × interval cell, report planned N, adjudicable N, O1–O5 counts, O2/planned-N, O2/(O1+O2), replay-state preservation among O1/O2, and 95% confidence intervals. Cell-level binomial intervals use exact Clopper–Pearson intervals.

Timing measures: median, IQR, mean, SD, and range. Report full cohort and the pre-specified timing-tolerance sensitivity summary (within ±10 ms).

## Pre-specified contrasts

At each of four ACK-to-fault intervals, compare D2 vs D0 and D3 vs D0 for:
1. O1/state preservation.
2. O2/replay violation among adjudicable O1/O2 trials.

Use two-sided Fisher exact tests, Newcombe-Wilson 95% risk-difference confidence intervals, and Holm correction separately within each outcome family across eight contrasts. D2 vs D3 is exploratory/descriptive.

## Interpretation

- Primary emphasis is cell counts, proportions, and uncertainty intervals.
- N=10 per cell is not derived from a formal power analysis; inferential results are secondary and low-powered.
- A non-significant result is not evidence of equivalence or absence of effect.
- No equivalence/non-inferiority claim.
- If a contrast is not estimable, report it as not estimable.
- RQ3 inferential tests are exploratory because its frozen protocol did not specify confirmatory testing.
