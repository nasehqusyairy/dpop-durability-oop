# Final Integrity Audit — Existing Experiment Runs

This audit summarizes checks reproducible from the raw run artifacts and project verification tools. It is not a dataset-freeze operation and does not create a frozen derived dataset.

## Primary cohort

- Run: `run-20261123t132519893-95c4f1`
- 120 planned/recorded trials; 12 cells; 10 repetitions per cell.
- Dataset validator timestamped reports: VALID.
- Event ledger sequence/hash-chain: verified by the analysis notebook.
- Matrix/result/CSV consistency: verified by the analysis notebook.
- Cleanup: all trial records report verified cleanup.
- ACK-to-fault deviation: all trials within ±10 ms; maximum absolute deviation 2.378552 ms.
- Outcomes: O1=80, O2=40, O3=O4=O5=0.

## Separate RQ3 cohort

- Run: `run-20261123t133643765-f4fe5b`
- 80 planned/recorded trials; 8 cells; 10 repetitions per cell.
- Timestamped corrected dataset-validation reports: VALID.
- Historical `validation/dataset-validation.json` remains INVALID due the earlier validator phase-selection bug; it is preserved unchanged and is not the latest corrected report.
- Event ledger sequence/hash-chain: verified by the analysis notebook.
- Matrix/result/CSV consistency: verified by the analysis notebook.
- Cleanup: all trial records report verified cleanup.
- ACK-to-fault deviation: all trials within ±10 ms; maximum absolute deviation 2.035019 ms.
- Outcomes: O1=40, O2=40, O3=O4=O5=0.
- Closed-gate probe: 40/40 passed.
- Fresh legitimate proof control: 80/80 passed.
- Post-restoration state evidence: 40/40 passed.

## Integrity boundary

`VALID` is structural consistency, not statistical validation or proof of the research hypothesis. The notebook performs the analysis independently from the raw trial-level records. The two cohorts remain separate.
