# Data Provenance and Derived Dataset Construction

## Original experiment runs

The raw experiment records are retained under `results/`:

- Primary RQ1/RQ2: `results/run-20261123t132519893-95c4f1/`
- Separate RQ3 mitigation cohort: `results/run-20261123t133643765-f4fe5b/`

Within each run, the canonical trial-level export is `raw/trials.jsonl`. The notebook cross-checks it against:

- `matrix.json` — planned factors and trial IDs.
- `raw/dataset.csv` — tabular projection.
- `ledger.jsonl` — append-only hash-chained event evidence.
- `manifest.json` — run metadata and completion status.
- `validation/` — dataset validation history.

The notebook also verifies the frozen config/matrix and authorization artifact hashes. The primary frozen config retains its original `statisticalPlanFile` metadata path; that source document was reorganized and is preserved byte-for-byte at `records/protocol-freeze/primary-statistical-plan-at-freeze.md`.

## How the analysis dataset is derived

The notebook `analysis/statistical-analysis.ipynb`:

1. Reads the original JSONL records from the two run directories.
2. Flattens each record's `factors` object into analysis columns.
3. Derives timing deviation as `actualAckToFaultMs - targetAckToFaultMs`. The original `timingDeviation` field is null and is not edited.
4. Adds derived eligibility and control flags without modifying the source records.
5. Cross-checks trial IDs/factors/outcomes against the planned matrix and CSV projection.
6. Verifies ledger sequence, previous-hash links, and event hashes.
7. Selects the latest timestamped valid dataset-validation report. It retains and reports the historical RQ3 `dataset-validation.json` INVALID report instead of hiding it.

## Manual derived dataset snapshot

No derived/frozen dataset snapshot is pre-created in this project archive.

In the notebook's explicit **Optional export** cell, set `EXPORT_DERIVED_DATASET = True` and execute that cell after reviewing the dataset-construction checks. It writes analysis-ready CSVs and a source/hash manifest under `analysis/derived-data/`. The researcher can then inspect, version, and freeze that snapshot manually. The generated snapshot is a derived dataset, not raw experimental evidence.

## Immutability

Do not edit files under `results/run-*/`. Analysis transformations, tables, figures, and optional derived snapshots belong under `analysis/`.

## Historical path metadata

The original run manifests and frozen config metadata still refer to the workspace paths that existed at execution time (for example, `configs/phase1.3/...`). Those path strings are not rewritten because the run artifacts and frozen config bytes are preserved. In this archive, the corresponding frozen config and matrix are located at:

- `configs/confirmatory/primary-rq1-rq2-frozen.json`
- `matrices/confirmatory/primary-rq1-rq2-frozen-matrix.json`
- `configs/confirmatory/rq3-mitigation-v2-frozen.json`
- `matrices/confirmatory/rq3-mitigation-v2-frozen-matrix.json`

The original statistical-plan source referenced by the primary config is preserved at `records/protocol-freeze/primary-statistical-plan-at-freeze.md`; the readable normalized copy is `docs/statistical-analysis-plan.md`.
