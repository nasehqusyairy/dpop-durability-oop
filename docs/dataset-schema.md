# Dataset Schema

## Trial records

Each `trials/<trialId>/result.json` contains schema version, experiment/run/trial IDs, status and oracle, factor values, proof hash, Redis/HTTP ACK evidence, pre-fault and recovered-state observations, ACK-to-fault and recovery timings, replay status, cleanup status, and smoke marker. Secrets and raw proofs/JTIs are excluded.

## Event ledger

`ledger.jsonl` records ordered lifecycle events with event IDs, wall and monotonic timestamps, previous-event hash, and event hash. It includes configuration and matrix hashes, Redis identity/effective settings, DPoP acceptance, fault and recovery observations, replay classification, and cleanup. The pre-fault state event records the replay key, PTTL, Redis `TIME` sampled atomically with PTTL, and the derived absolute expiration deadline. Recovery computes the remaining lifetime against Redis `TIME` and uses `PXAT`/`PEXPIREAT` to preserve that deadline without extending it by a client/server network round trip. Existing recovered keys are clamped to the ledger deadline; expired keys are removed rather than restored.

## CSV and JSONL projections

`raw/trials.jsonl` contains one JSON result per trial; `raw/events.jsonl` preserves the ledger; `raw/dataset.csv` provides a tabular view of the primary outcome fields.

The files directly under `raw/` are the **current export projection**. They are refreshed when the canonical trial results or ledger change, such as after a resume. Export revisions are preserved immutably under `raw/exports/export-NNNNNN/`:

- `trials.jsonl`
- `events.jsonl`
- `dataset.csv`
- `manifest.json` containing version, creation time, row/event counts, and SHA-256 hashes.

`raw/exports/index.json` points to the latest immutable revision and records its hashes. Re-exporting unchanged artifacts does not create another revision. A changed projection creates a new immutable revision before the current projection is updated. Existing legacy exports are preserved as the first snapshot before they are updated. The validator checks snapshot hashes, index consistency, and that the current projection matches the latest snapshot.

## Validation

Validation compares canonical result records to both current exports, compares exported events to the hash-checked ledger, cross-checks classifications, ACKs, state observations, timing fields, cleanup status, run and experiment IDs, and planned matrix factors. It detects missing/duplicate/unplanned trial rows. Infrastructure failures remain in the dataset with O4 and their artifacts are retained.

`classification: VALID` means only that the available artifacts are structurally consistent; `researchConclusion` remains `NOT_ASSESSED_BY_STRUCTURAL_VALIDATION`.

Some fields have no independent ledger source in the current schema. In particular, `startedAt`/`finishedAt`, `errorDetail`, and `dataIntegrity` are validated for shape or secret leakage but cannot be independently confirmed from the event ledger. CSV intentionally projects only its declared headers; other result fields are cross-checked through canonical JSONL and result records.


## Extended failure-model metrics

The result records and CSV projection additionally include:

- `serviceDowntimeMs`: fault-request timestamp to recovery-ready timestamp.
- `acknowledgedReplayStateLost`: true when the replay key was present before fault and absent after recovery.
- `replicationLagBytes`: non-negative primary-minus-replica replication offset observed immediately before F4 fault; null when offsets are unavailable.
- `failoverPromotionReply`: Redis reply to `REPLICAOF NO ONE` (F4 only).
- `failoverEvidence`: nested primary/replica offset snapshots and promotion evidence in `result.json`/JSONL.

Do not interpret null replication lag as zero. F2 and F4 meanings and their limitations are specified in `docs/protocol/failure-model-extension-f2-f4.md`.


## Additional temporal and transition measurements (2026-12-07)

- `proofValidityMs`: effective per-trial DPoP proof lifetime.
- `proofAgeAtRecoveryMs`: proof age at Redis recovery readiness.
- `replayDelayMs`: configured delay after recovery and before exact replay.
- `proofAgeAtReplayMs`: measured proof age at exact replay.
- `replicaLagMode`: configured F4 lag injection (`none` or `disconnect_before_ack`); measured `replicationLagBytes` remains authoritative.
- `gateProbeCount` and `gateProbe503Count`: per-trial gate-closed probe totals, cross-checkable against `recovery_gate_closed_probe` events.
- Each `recovery_gate_closed_probe` event includes actual response status, reason, latency, expected response, and pass flag.
