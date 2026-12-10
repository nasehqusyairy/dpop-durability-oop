# Extended failure-model cohort: F2 and F4

This is a new, separate 240-trial cohort. The frozen F1 primary cohort (120 trials) and frozen RQ3 mitigation cohort (80 trials) are not modified.

## Design

- Durability treatments: D0, D2, D3.
- Failure models: F2, F4.
- ACK-to-fault intervals: 100, 500, 2,000, 10,000 ms.
- Repetitions: 10 per cell.
- Mitigation: none.
- Planned trials: 3 × 2 × 4 × 10 = 240.
- Redis image/version and DPoP proof profile remain aligned with the existing frozen protocol.

## F2 implementation identity

The F2 implementation is pinned to LazyFS commit
`b85ac4ba2a182e083e248a3af6a86b1045f4fbb0`. This revision includes a
fault-worker graceful-shutdown fix and CMake 4 build compatibility only;
the `lazyfs::clear-cache` command semantics and experimental factors remain
unchanged. The maintenance amendment is recorded in
`docs/audit/lazyfs-implementation-maintenance-amendment.md`. The execution
gate binds the current extension config and matrix hashes to the explicit
240-trial authorization.

## F2 — LazyFS unsynced-write-loss proxy

LazyFS `clear-cache` is used to discard cached filesystem pages that have not been synchronized to the backing directory. Redis is then stopped and recreated against a fresh LazyFS mount over the same backing directory. This is a controlled proxy for loss of unflushed filesystem cache.

**Interpretation boundary:** F2 is not a physical power failure, kernel crash, or storage-device failure. Results must be described as LazyFS unsynced-write-loss proxy results. No claim about real power-loss behavior is permitted.

## F4 — Redis primary/replica failover

Each trial starts one Redis primary and one Redis replica on an isolated per-trial Docker network. The replica uses Redis asynchronous replication. The proof is acknowledged by the primary; after the configured ACK-to-fault interval, the primary is SIGKILLed and the replica is promoted using `REPLICAOF NO ONE`.

The implementation records primary and replica replication offsets immediately before fault injection, the observed offset gap, promotion response, recovery duration, service downtime, replay-state presence, and exact-replay outcome.

**Interpretation boundary:** this is a controlled single-primary/single-replica failover experiment with manual promotion. It is not a Redis Sentinel or Redis Cluster experiment and does not establish behavior under quorum-based orchestration, network partitions, or synchronous replication.

## Outcomes and metrics

Primary security/durability outcomes:

- Oracle O1/O2 counts and exact-replay acceptance rate.
- Replay-state presence after recovery.
- `acknowledgedReplayStateLost` (true when the acknowledged replay key is absent after recovery).

Operational outcomes:

- `recoveryDurationMs`: recovery-ready minus restart/promotion request.
- `serviceDowntimeMs`: recovery-ready minus fault request.
- `replicationLagBytes`: primary replication offset minus replica offset observed immediately before F4 fault, floored at zero when both offsets are numeric.
- `failoverPromotionReply`: Redis promotion command response.

Missing replication-offset fields are retained as null, not imputed as zero.

## Execution safeguards

`preflight` executes disposable F2 and F4 smoke trials before confirmatory collection. Both must complete and pass dataset validation. The extended cohort is authorized through the single `[Y/n]` confirmation in `run-all`; the resulting authorization artifact remains bound to the exact config hash and matrix hash.

The original frozen F1 and RQ3 artifacts remain byte-for-byte unchanged. The combined analysis dataset is generated only from the completed 120-trial F1 run and 240-trial F2/F4 run; RQ3 remains separate.
