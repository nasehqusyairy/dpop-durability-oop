# DPoP Replay-State Durability Experiment

This repository contains the experimental implementation, original trial evidence, frozen experiment configurations/matrices, and a reproducible Jupyter Notebook for statistical analysis.

The project evaluates Redis replay-state durability and request latency across backend failure models, temporal/protocol conditions governing exact DPoP replay after state loss, and ledger-backed recovery with a fail-closed gate.

## Research scope

- **Frozen primary cohort (F1):** 120 trials, D0/D2/D3 × F1 × four ACK-to-fault intervals × 10 repetitions.
- **Extended failure cohort (F2/F4):** 240 trials, D0/D2/D3 × F2/F4 × four ACK-to-fault intervals × 10 repetitions.
- **Separate mitigation cohort (RQ3):** 80 trials, D0/F1 × `none`/`recovery_gate` × four intervals × 10 repetitions.
- **F1:** Redis process SIGKILL and restart.
- **F2:** LazyFS unsynced-write-loss proxy. It is not a physical power failure or hardware power-cut test.
- **F4:** one Redis primary/replica pair using asynchronous replication and manual promotion. It is not Redis Sentinel/Cluster.
- **RQ2 protocol-factor cohort:** 180 deterministic verifier-level cases: proof lifetime (15/30/60s) × future clock-skew tolerance (0/5/10/15s) × request binding (valid/method mismatch/URI mismatch) × five repetitions. This is a separate protocol experiment using the production DPoP verifier and an in-memory post-ACK state-loss abstraction; it is not Redis durability evidence.
- Pilot data are not included in the confirmatory cohorts.

The expanded RQ mapping and measurement boundaries are documented in `docs/research-design.md`. F4's prior trials observed zero replication offset gap; they must not be presented as empirical evidence of acknowledged-write loss on a lagging replica.

## Start here

1. Read [`docs/research-design.md`](docs/research-design.md).
2. Read the cohort protocols in [`docs/protocol/`](docs/protocol/).
3. Review [`docs/data-provenance.md`](docs/data-provenance.md) before handling data.
4. Open [`analysis/statistical-analysis.ipynb`](analysis/statistical-analysis.ipynb) to inspect dataset construction and analysis.
5. Read [`docs/workflow.md`](docs/workflow.md) for the reproducible workflow.
6. Read [`docs/protocol/failure-model-extension-f2-f4.md`](docs/protocol/failure-model-extension-f2-f4.md) for F2/F4 definitions and interpretation boundaries.
7. Open [`analysis/failure-model-comparison.ipynb`](analysis/failure-model-comparison.ipynb) after `run-all` to analyze F1/F2/F4 separately.

## Directory map

```text
analysis/
  failure-model-comparison.ipynb   # stratified F1/F2/F4 analysis (after run-all)
  statistical-analysis.ipynb       # dataset construction, checks, statistics, discussion
  README.md
  outputs/                         # reproducible tables and figures from the notebook
configs/
  confirmatory/                    # exact frozen configurations (hash-preserving)
  smoke.json, f2-smoke.json, pilot...
matrices/
  confirmatory/                    # exact frozen matrices and CSV projections
docs/
  protocol/                        # readable protocol documents
  audit/                           # audit/validation history and interpretation boundaries
  research-design.md
  statistical-analysis-plan.md
  data-provenance.md
  workflow.md
  setup.md
records/
  protocol-freeze/                 # original freeze records and source documents
  proposals/                       # unapproved design artifacts retained as records
  historical-audit/                # historical audit artifact
results/
  run-*/                           # original experiment outputs; do not edit
src/, bin/, scripts/, tests/        # experiment implementation and verification tools
```

## Reproducibility

- Experiment implementation: Node.js (see `package.json`).
- Analysis: Python/Jupyter (see `requirements-analysis.txt`).
- Raw experiment data are retained in `results/run-*/`.
- The notebook derives its analysis tables directly from each run's `raw/trials.jsonl` and cross-checks against the matrix, CSV projection, validation reports, and hash-chained event ledger.
- **No derived dataset snapshot is included by default.** The notebook has an explicit optional export cell so the researcher can inspect and generate a derived dataset and manifest manually.

## Integrity boundary

The frozen configuration, matrix, authorization, and freeze-record files are preserved byte-for-byte. Some of those original execution metadata contain internal workflow labels and historical source paths; these labels are not research-methodology phases. Paths were reorganized in this archive, while file contents and hashes were retained.

The `results/` directory is original evidence. Do not edit it. Create derived files under `analysis/` only.


## RQ1–RQ3 expanded confirmatory run (2026-12-07)

The expanded collection contains seven source cohorts organized into five treatments rather than ordered by research question:

| Treatment | Composition | Trials |
|---|---|---:|
| T1 — Redis process crash/restart | Frozen primary cohort | 120 |
| T2 — LazyFS write-loss proxy | F2 rows from shared extension (120) + F2 interval refinement (120) | 240 |
| T3 — Primary/replica failover | F4 rows from shared extension (120) + controlled replica lag (240) | 360 |
| T4 — Temporal replay exposure | Temporal exact-replay cohort | 210 |
| T5 — Ledger-backed recovery gate | RQ3 V2 (80) + factorial (160) | 240 |
| **Total** | | **1,170** |

The shared F2/F4 extension matrix is executed once and referenced by T2 and T3 using separate factor filters. Each treatment writes a treatment-scoped JSONL/CSV projection and manifest under `analysis/outputs/`, while canonical source run directories remain immutable under `results/`. The notebooks continue to use trial-level source evidence and the treatment manifests provide the explicit mapping.

The RQ2 deterministic protocol verifier is also executed within T4, but its 180 deterministic cases are a separate verifier artifact and are not included in the 1,170 backend trials. Smoke trials are run by `preflight` and are not confirmatory observations.

The original frozen configuration and matrix hashes are preserved. For readable treatment names, the main orchestration exposes D1 as an alias of source D0 (no persistence), and F3 as an alias of source F4 (primary/replica failover). Historical configs, freeze records, and raw trial data retain their original D0/F4 identifiers.

## Dataset validator note (2026-12-07)

The dataset validator compares replay-state PTTL values against the ledger event
recorded at the same measurement point. The post-recovery inspection and the
pre-replay inspection are separate Redis reads; PTTL is expected to decrease
between them. `stateAfterRedisRestartPttlMs` / `stateAfterRestorationPttlMs`
remain checked against their corresponding recovery-inspection events, while
`replayStatePttlMs` is checked against `replay_response.pttlBeforeReplayMs`.

## Running the reorganized experiment workflow

The experiment orchestration is now a JavaScript class and the Bash entrypoint is only a launcher.

```bash
npm run preflight
./run-all
```

`preflight` runs host checks, the automated test suite, frozen-config readiness checks, and disposable smoke trials. `run-all` then asks once for `[Y/n]` approval and executes the five named treatments (1,170 planned trials). Each T1–T5 treatment owns its matrix trial loop and invokes the per-trial protocol directly. Shared classes are limited to matrix/config validation, run-artifact storage, and individual trial instruments/procedures; there is no generic runner or run-collection class. See [`docs/architecture/REFACTOR-20261209-v5.md`](docs/architecture/REFACTOR-20261209-v5.md) and [`docs/architecture/treatment-class-map.mmd`](docs/architecture/treatment-class-map.mmd).
