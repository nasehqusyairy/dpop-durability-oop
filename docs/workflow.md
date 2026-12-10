# Reproducible Research Workflow

This is a research-artifact workflow, not a sequence of AI project phases.

1. **Experiment execution:** invoke the named treatment class, which validates its authorization and owns its matrix trial loop. Original results are written to a new run directory.
2. **Structural validation:** validate the run. Keep validation reports and historical reports; do not overwrite or delete evidence.
3. **Integrity review:** check the matrix/result/CSV consistency, ledger integrity, authorization hashes, timing, controls, and cleanup.
4. **Dataset construction:** open `analysis/statistical-analysis.ipynb`; review the transparent construction cell and cross-checks.
5. **Optional snapshot generation:** explicitly enable the export cell to create derived CSVs and a source/hash manifest. Review the files before manually declaring them frozen.
6. **Statistical analysis:** execute the notebook from top to bottom. Tables, figures, tests, and discussion are reproducible from the original trial records.
7. **Manuscript preparation:** map the analysis to the formal research questions, report uncertainty and limitations, and keep exploratory analyses clearly labelled.


## Five-treatment experiment workflow

The current workflow separates checks from research data collection:

1. Run `npm run preflight` for host readiness, test suite, frozen-config checks, and disposable smoke datasets.
2. Run `./run-all`. It requests one `[Y/n]` confirmation.
3. `DPoPDurabilityExperiment.main()` executes T1 through T5 in the order shown in `docs/architecture/dpop-experiment-flow.drawio`.
4. Each treatment writes a treatment-scoped JSONL/CSV projection and manifest. The canonical source run directories remain immutable.
5. The analysis notebooks consume the datasets after collection; RQ1/RQ2/RQ3 are analysis perspectives, not execution-order groups.


The workflow creates fresh run IDs and preserves all pre-existing `results/run-*` evidence; it never overwrites, resumes, or deletes an existing run. Authorization files, treatment projections, logs, and audits are timestamped per invocation. F2/F4 smoke runs are integration preflights, not confirmatory observations.
