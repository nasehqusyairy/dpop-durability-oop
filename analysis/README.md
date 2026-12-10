# RQ1–RQ3 analysis notebook

Use `rq1-rq3-analysis-revised-20261207.ipynb` after `./run-all` completes.

The notebook discovers completed runs from `results/*/manifest.json`, reads canonical `trials/*/result.json` records and the hash-chained `ledger.jsonl`, and reads the deterministic RQ2 protocol matrix under `analysis/outputs/`.

Key safeguards:
- F4 lag evidence is counted only when the measured `replicationLagBytes` is positive.
- RQ2 empirical replay rates come from the D0/F1 temporal cohort; the deterministic protocol matrix is reported separately as verifier-rule/control evidence.
- RQ3 fail-closed evidence is derived by parsing each `recovery_gate_closed_probe` event and checking its actual status/reason/`passed` field.
- Zero events are reported with confidence intervals, not interpreted as zero risk.
- Raw run artifacts are read-only; derived tables are written to a timestamped analysis output folder.
