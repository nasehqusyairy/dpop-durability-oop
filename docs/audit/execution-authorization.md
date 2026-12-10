# Execution Authorization Records

The authorization files are retained under `results/` with a per-invocation timestamp in their filenames:

- `confirmatory-execution-authorization-<run-all-stamp>.json` — primary 120-trial cohort.
- `failure-matrix-execution-authorization-<run-all-stamp>.json` — separate 240-trial F2/F4 extension.
- `rq3-v2-verified-execution-authorization-<run-all-stamp>.json` — separate 80-trial mitigation cohort.

They bind the authorization to the frozen config hash, matrix hash, file hashes, and freeze-record hash. The analysis notebook independently recomputes and cross-checks those hashes against the original files and run manifests.

Authorization records are execution provenance, not statistical results.
