# Protocol Freeze Candidate — RQ1/RQ2

**Status: Ready for explicit user approval; this package does not itself authorize execution.**

## Frozen-design candidate

- Durability: D0 (no persistence), D2 (AOF `appendfsync everysec`), D3 (AOF `appendfsync always`).
- Failure model: F1 only — Redis process SIGKILL and restart with same storage/config.
- ACK-to-fault target: 100, 500, 2,000, and 10,000 ms; timing tolerance ±10 ms.
- Repetitions: 10 per cell; 120 trials total.
- DPoP ES256; proof validity 60,000 ms; future skew 0; replay TTL 65,000 ms (5,000-ms margin); no nonce; POST `/resource`.
- Mitigation: none for this primary cohort.
- D1 excluded (RDB snapshot trigger not validated in this fresh-state/window).
- F2 excluded (LazyFS integration blocked; do not generalize F1 results to power/storage failure).
- Redis 7.4.12 immutable image digest as currently pinned in config; D2/D3 exact settings must be approved and verified before freeze.
- Pilot data remain separate and are not pooled.

## Outcome and retention rules

O1 = exact replay rejected because replay state remains effective. O2 = identical still-valid proof accepted after replay-state loss (security violation). O3 = proof expired; not evidence of replay protection. O4 = infrastructure/execution failure. O5 = ambiguous/inconsistent; quarantine/manual review. Retain every planned trial; no outcome-based exclusions.

## Statistical plan

See `STATISTICAL_ANALYSIS_PLAN_RQ1_RQ2.md`. Cell-level descriptive counts, proportions, and exact 95% CIs are primary. Eight pre-specified D2-vs-D0/D3-vs-D0 contrasts across four intervals are secondary inferential analyses per outcome family, Fisher's exact test, Newcombe-Wilson risk-difference CIs, Holm correction. D2-vs-D3 exploratory. Small N is acknowledged; no equivalence claims.

## Approval and freeze

A user must run `scripts/freeze-rq1-rq2.sh`, review the displayed scope, and type the exact approval phrase. The script creates a new frozen config (leaves the proposed config untouched), validates it, generates a fresh matrix and CSV, and records config/protocol/statistical-plan/matrix hashes. This is a **protocol/artifact freeze only**. It does not execute trials or authorize data collection. Confirmatory execution remains gated by a separate execution-readiness and authorization step.
