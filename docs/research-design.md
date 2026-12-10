# Research Design

## Objective

Evaluate Redis replay-state durability, the protocol conditions that bound exact DPoP replay after state loss, and the availability/security behavior of ledger-backed recovery with a fail-closed gate.

The original frozen primary cohort evaluates F1: Redis process SIGKILL followed by restart with the same storage and configuration. The separately approved extension adds F2 (LazyFS unsynced-write-loss proxy) and F4 (Redis primary/replica failover), with explicit interpretation boundaries described below. It does not claim physical power-loss or storage-hardware-failure evidence.

## Cohorts

### Primary cohort — RQ1/RQ2

A 3 × 1 × 4 factorial design with 10 repetitions per cell:

| Factor | Levels |
|---|---|
| Durability | D0, D2, D3 |
| Failure model | F1 |
| ACK-to-fault target | 100, 500, 2,000, 10,000 ms |
| Replay-state TTL | 65,000 ms |
| Mitigation | none |
| Repetitions | 10 per cell |
| Planned trials | 120 |

Durability treatments:

- **D0:** Redis persistence disabled (`appendonly no`).
- **D2:** AOF enabled, `appendfsync everysec`.
- **D3:** AOF enabled, `appendfsync always`.

D1 is excluded because the RDB snapshot trigger was not validated for the fresh-state/ACK-to-fault window.

### Separate mitigation cohort — RQ3

A 2 × 4 design with 10 repetitions per cell:

| Factor | Levels |
|---|---|
| Durability | D0 |
| Failure model | F1 |
| Mitigation | `none`, `recovery_gate` |
| ACK-to-fault target | 100, 500, 2,000, 10,000 ms |
| Replay-state TTL | 65,000 ms |
| Repetitions | 10 per cell |
| Planned trials | 80 |

RQ3 is a separate cohort. It is not pooled with the primary cohort.

## Outcome classification

- **O1:** Replay state is effective/present after recovery and the exact replay is rejected.
- **O2:** Replay state is lost and the still-valid exact proof is accepted.
- **O3:** Proof is expired or otherwise invalid; rejection is not treated as replay-protection success.
- **O4:** Infrastructure/execution failure.
- **O5:** Unexpected or ambiguous evidence; retained and quarantined for review.

No outcome-based exclusion is allowed. O3–O5 remain visible in trial flow and are not silently forced into O1/O2.

## Operational controls

The experiment records Redis ACK, HTTP ACK, pre-fault replay state, recovery evidence, replay response, timing, and cleanup. RQ3 additionally records a closed-gate probe before restoration and a fresh legitimate-proof positive control.

## Research-question mapping

The current statistical plan operationalizes:

- RQ1: replay-state preservation/loss after recovery.
- RQ2: acceptance of the identical still-valid DPoP proof after replay-state loss.
- RQ3: mitigation of replay acceptance through recovery gate and ledger-backed restoration.

These are outcome mappings from the experiment records. Verify the final prose of the formal research questions before manuscript submission.


## Extended failure-model cohort (F2/F4)

The original frozen F1 primary cohort remains unchanged. A separate 240-trial extension compares D0/D2/D3 under F2 and F4, with four ACK-to-fault intervals and ten repetitions per cell. F2 is explicitly a LazyFS unsynced-write-loss proxy, not physical power failure. F4 is a controlled one-primary/one-replica Redis asynchronous-replication failover with manual promotion, not Sentinel/Cluster. See `docs/protocol/failure-model-extension-f2-f4.md`.

The combined analysis export includes the 120 F1 trials and 240 F2/F4 trials, but all statistical comparisons remain stratified by failure model. RQ3 remains a separate mitigation cohort and is not included in that combined failure-model dataset.


## Expanded research-question implementation

### RQ1 — Durability, request latency, and loss window

The existing D0/D2/D3 × F1/F2/F4 cohorts remain the backend-failure evidence. Each trial now records end-to-end request latency, DPoP verification latency, and Redis replay-state write latency separately from response headers. The result projection also includes these timing fields. ACK-to-fault intervals remain the controlled loss-window observation points. F4 remains an asynchronous replication/manual-promotion scenario; the previous cohort observed zero replication offset gap in all trials. Therefore, the existing F4 results do not establish loss under a lagging replica. A non-zero-lag failover claim must not be made from this cohort.

### RQ2 — Temporal and request-binding factors

`node scripts/rq2-protocol-matrix.mjs <output-directory>` runs a deterministic 180-case protocol-factor matrix using the production DPoP signer/verifier. Factors are proof lifetime (15/30/60 seconds), tolerated future clock skew (0/5/10/15 seconds), and request binding (valid/method mismatch/URI mismatch), with five repetitions per cell. It tests the proof validity boundary immediately before and at expiry and evaluates whether the exact proof remains verifiable after an acknowledged replay-state-loss model. This protocol matrix uses deterministic time and an in-memory state-loss abstraction; it is not Redis durability or backend-failure evidence. It is analyzed separately from F1/F2/F4.

### RQ3 — Recovery, fail-closed behavior, and transition latency

The existing 80-trial ledger/recovery-gate cohort is retained. Results now explicitly export restoration duration, closed-gate probe latency, fresh-control latency, DPoP verification latency, Redis write latency, and end-to-end request latency. The gate remains closed until ledger verification and replay-state restoration succeed.

### Measurement boundaries

Latency values are measured within the local experimental host and should be interpreted as comparative measurements in this environment, not production network latency. DPoP verification timing excludes Redis write time; Redis write timing excludes signature verification; end-to-end request timing includes both plus HTTP/application overhead. The RQ2 protocol-factor matrix is a separate verifier-level experiment and must not be pooled with Redis failure cohorts.


## Expanded RQ1–RQ3 protocol (2026-12-07)

The current `run-all` adds:
- F2/D2 interval refinement at 750, 1000, 1250, and 1500 ms (120 trials across D0/D2/D3).
- F4 controlled replica disconnection and immediate reattachment before primary fault (240 trials; two lag modes). Nonzero lag is established only by observed positive primary-minus-replica replication offset.
- RQ2 temporal exact replay after actual D0/F1 state loss, varying proof validity (15/30/60 s) and replay delay after recovery (0/5/10/15/30/45/60 s), 210 trials.
- RQ3 factorial comparison D0/D3 × no gate/recovery gate, with five repeated closed-gate probes, 160 trials.

The F4 injection is a controlled replication disconnection and reattachment. It is not production failover orchestration; zero-gap trials remain controls. RQ2 empirical success rates are conditional on the tested D0/F1 failure and deterministic delay grid; they are not universal attacker probabilities. RQ3 gate 503 claims must be derived from parsed `recovery_gate_closed_probe` events, not from log-file existence.
