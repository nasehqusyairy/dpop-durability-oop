# Implementation update for expanded RQ1–RQ3

## Included changes

1. Resource-server responses expose separate nanosecond measurements for DPoP verification and Redis `SET NX PX` replay-state writes.
2. Trial result records retain end-to-end request latency, DPoP verification latency, Redis write latency, replay latency, closed-gate probe latency, fresh-control latency, and ledger restoration duration. CSV projection includes these fields.
3. `verifyDpopProof` supports explicit `futureSkewSeconds` tolerance; default remains zero, preserving frozen baseline behavior.
4. Frozen timing tolerance is read from `confirmatory.timingToleranceMs` (with pilot fallback), fixing null timing metadata in confirmatory trials.
5. `scripts/rq2-protocol-matrix.mjs` adds a separate deterministic 180-case RQ2 protocol-factor experiment. `run-all` invokes it and stores CSV/summary in a timestamped analysis output directory.
6. Automated tests cover clock-skew boundaries and latency response headers.

## Validation performed in the build environment

- JavaScript syntax checks and `bash -n run-all` passed.
- `npm test`: 76 tests passed, 0 failed.
- Frozen primary, F2/F4 extension, RQ3 V2, F2 smoke, and F4 smoke configurations validated.
- Primary confirmatory dry-run passed configuration, matrix, freeze-hash, statistical-plan-hash, memory/disk, Node, and test checks.

## Host-specific execution not performed here

The build container has no Docker executable/daemon and no accessible `/dev/fuse`; therefore it cannot execute `run-all`, F2 LazyFS integration, or Redis trials. On the target Ubuntu host, `run-all` requires the pinned LazyFS checkout and binary, FUSE configuration, Docker daemon, and pinned Redis image already available locally. The script intentionally stops if prerequisites are missing.

## Scientific interpretation boundaries

- The RQ2 180-case matrix uses the production DPoP signer/verifier with deterministic time and an in-memory post-ACK replay-state-loss abstraction. It isolates proof lifetime, future clock-skew tolerance, and method/URI binding; it is not Redis durability or backend-failure evidence and must be analyzed separately.
- The existing F4 asynchronous-replication implementation records primary/replica offsets, but the previous 120 F4 trials observed zero-byte lag in every trial. The package does not claim those trials prove loss under a lagging replica. A failover-loss claim requires a controlled non-zero-lag scenario and evidence that lag existed at promotion.
- Latency values are local-host comparative measurements. Verification latency excludes Redis write time; Redis write latency excludes signature verification; end-to-end request latency includes application and HTTP overhead.
- Existing frozen protocol/config/matrix/freeze records were not modified. Original results and generated analysis outputs are excluded from this clean execution package; `run-all` creates fresh timestamped results/logs.


## 2026-12-07 — Extended confirmatory RQ cohorts

- Added a hash-bound `research-matrix` runner profile for independently frozen, additional cohorts.
- Added F2 intermediate ACK-to-fault refinement (750, 1000, 1250, 1500 ms; D0/D2/D3; 120 trials).
- Added F4 controlled replication-disconnection factor (`none` vs `disconnect_before_ack`) and records reconnection request plus measured replication offset gap (240 trials). A trial is evidence of nonzero lag only when `replicationLagBytes > 0`; zero-gap trials remain explicit controls.
- Added an RQ2 temporal replay-delay cohort using actual D0/F1 state loss, per-trial proof validity (15/30/60 s), and replay delay (0/5/10/15/30/45/60 s; 210 trials).
- Expanded RQ3 to D0 and D3, each with no gate/recovery gate over four ACK-to-fault intervals (160 trials).
- Added replay-delay and proof-age fields to the dataset projection. `run-all` executes all added cohorts after the existing cohorts and structural audits.
- The controlled F4 disconnection is a laboratory injection; it must be validated by nonzero measured offset gap rather than assumed successful from the configuration label.


## 2026-12-07 — RQ2 temporal completion-status correction

- Separated protocol outcome classification from run execution completion.
- Added a protocol-scoped terminal-outcome policy: O3/`INVALID_TRIAL` counts as resolved only for `dpop-rq2-temporal-replay-exposure`, where expired-proof rejection is an intended factor outcome.
- Applied the same policy to initial run completion and resume planning/status derivation. A stale `INCOMPLETE` manifest can be reconciled to `COMPLETE` only after dataset validation, with an append-only `run_status_reconciled` ledger event. O3 remains O3 and is not relabeled as a successful replay-protection outcome.
- Added regression tests proving RQ2 O3 outcomes are not rerun, while `INVALID_TRIAL` remains non-terminal for other experiment protocols.
- Validation: `node --test` — 80 tests passed, 0 failed. Existing 210-trial RQ2 data derives to `COMPLETE` (130 `SECURITY_VIOLATION`, 80 `INVALID_TRIAL`) without changing trial records.
- No experiment was executed during this code correction. Existing result directories, ledgers, manifests, and logs were retained as supplied.
