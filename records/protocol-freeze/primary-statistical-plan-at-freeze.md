# Phase 1.3 RQ1/RQ2 — Statistical Analysis Plan (Pre-Registration Candidate)

**Status:** Proposed for explicit user approval before confirmatory execution.  
**Scope:** Confirmatory RQ1/RQ2 cohort only (D0/D2/D3 × F1 × four ACK-to-fault intervals × 10 repetitions; 120 planned trials).  
**Pilot:** Pilot data are excluded from confirmatory analyses.

## Experimental unit and analysis population

The experimental unit is one planned trial. All 120 planned trials remain in trial-flow accounting. No outcome-based exclusion is allowed. O4 (infrastructure/execution failure) and O5 (ambiguous/inconsistent outcome) are retained and reported as non-adjudicable protocol outcomes; they are not silently dropped or relabeled as research success. Report each cell's planned N, adjudicable N, O1–O5 counts, and timing/cleanup deviations.

## Outcomes

- **RQ1 — replay-state preservation:** Report observed recovered/effective replay-state status after restart. Define a binary preservation indicator only when state is directly verified: `1` = replay state effective/present and exact replay rejected (O1); `0` = replay state lost and identical still-valid proof accepted (O2). O3–O5 are not silently forced into either binary category; show separately.
- **RQ2 — replay security violation:** O2 is the event: an identical serialized DPoP proof is accepted after replay-state loss while the proof remains valid. Report O2 incidence over all planned trials (`O2 / planned N`) and a secondary evaluable proportion (`O2 / (O1+O2)`). O3 (expired proof) is a competing/non-adjudicable security outcome and must be separately counted. O4/O5 are non-adjudicable and retained.
- **Operational outcomes:** ACK-to-fault-request actual interval, timing deviation against ±10 ms tolerance, fault-completion time, recovery duration, cleanup status, and reason-coded outcomes. Timing target and fault-completion are distinct measurements.

## Descriptive reporting (primary emphasis)

For every durability × interval cell, provide counts O1–O5, planned N, adjudicable N, O2/planned-N, O2/(O1+O2), replay-state preservation among adjudicable O1/O2, and 95% confidence intervals. Use exact Clopper–Pearson intervals for binomial proportions when reporting cell-level O2 and state-preservation proportions. Report timing metrics with median, IQR, mean, SD, and observed range; do not interpret pilot timing estimates as confirmatory.

## Pre-specified comparisons

At each of the four ACK-to-fault intervals, compare D2 vs D0 and D3 vs D0 for (a) replay-state preservation and (b) O2 incidence among adjudicable O1/O2 trials. These are eight contrasts per outcome family. Use two-sided Fisher's exact test for the 2×2 count comparison. Report risk difference with 95% Newcombe-Wilson confidence interval. Apply Holm adjustment separately within each outcome family across its eight contrasts. D2 vs D3 comparisons are exploratory and reported descriptively; no additional confirmatory claims are made.

Because there are only 10 repetitions per cell, inferential results are low-powered and are secondary to cell-level counts, proportions, and uncertainty intervals. A non-significant result is not evidence of equivalence or absence of an effect. No equivalence/non-inferiority claim is planned. If a contrast is not testable due to zero adjudicable observations or all observations in one outcome category, report it as not estimable rather than manufacturing a test result.

## Missingness, deviations, and sensitivity reporting

- No post hoc exclusion based on outcome.
- O4/O5 remain in trial flow and primary planned-N incidence denominator.
- The adjudicable denominator (`O1+O2`) is reported as a secondary denominator; clearly state its conditioning.
- O3 is reported separately, with proof-expiration reason; it is not replay-protection success.
- Timing deviations (>10 ms) are retained and flagged. Report the full analysis and a pre-specified sensitivity summary restricted to trials within timing tolerance, without replacing the full cohort.
- Cleanup failure, image/config mismatch, or contradictory oracle/ledger evidence is reported; affected trial is O4/O5 as defined by the protocol and quarantined if ambiguous.

## Multiplicity and software

Holm correction is applied to the eight planned D2/D3-vs-D0 comparisons separately for each outcome family. Report raw and adjusted p-values, effect estimates, confidence intervals, and exact denominators. Record analysis software/version and script hash in the analysis manifest. The analysis script must be validated on synthetic fixtures before the dataset is opened for analysis.

## Interpretation boundary

The experiment evaluates Redis process SIGKILL/restart with the same storage and configuration (F1). It does not establish behavior under power loss, kernel crash, physical storage failure, or F2 lost-write faults. D1 is excluded because its snapshot-trigger behavior was not validated in the pilot. The practical replication count (10/cell) is not derived from a formal power analysis; conclusions must acknowledge this limitation.
