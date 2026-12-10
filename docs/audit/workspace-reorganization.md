# Workspace Reorganization Record

## Scope

The workspace was reorganized to remove AI/project-management phase naming from the active research workflow and to place statistical analysis directly under `analysis/`.

## Preserved evidence

- Original `results/` tree: 874 files; every file SHA-256 matched the supplied workspace after reorganization.
- Frozen primary and RQ3 configs, matrices, CSV projections, freeze records, and original source protocol/analysis-plan documents were copied byte-for-byte.
- Existing execution authorization records and run manifests remain unchanged.
- The historical RQ3 invalid validation report remains unchanged alongside corrected timestamped VALID reports.

## Dataset construction

No derived/frozen analysis dataset snapshot or dataset-freeze ZIP is included. The notebook reads the original `raw/trials.jsonl` files, constructs analysis columns transparently, and cross-checks the original matrix, CSV, ledger, validation history, and authorization hashes.

The optional derived-dataset export cell is disabled by default. The researcher must enable it, review its outputs and manifest, and decide manually whether to freeze that derived snapshot.

## Notebook and analysis outputs

`analysis/statistical-analysis.ipynb` was executed from top to bottom in the workspace. It completed without cell errors and its final checkpoint passed. Reproducible analysis tables and figures are stored under `analysis/outputs/`.

## Software verification

- `npm test`: 58/58 passed.
- `./runner validate`: VALID.
- `npm run rq3:workflow -- check`: READY_FOR_USER_REVIEW, 80-trial matrix; check-only and no files written.
- `npm run confirmatory:dry-run`: frozen config/matrix/protocol/authorization checks passed, but the local build environment does not contain Docker (`docker` command unavailable), so the environment gate correctly blocked execution. No experiment was run during this reorganization.

## Historical metadata

The original frozen execution artifacts retain some internal workflow labels and paths because changing their bytes would invalidate authorization/freeze hashes. These labels are historical execution metadata and are not part of the research methodology. Active documentation and directory names use research-artifact terminology.
