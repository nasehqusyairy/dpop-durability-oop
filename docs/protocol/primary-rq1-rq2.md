# Primary Protocol — RQ1/RQ2

## Frozen scope

- 120 trials: D0/D2/D3 × F1 × four ACK-to-fault targets × 10 repetitions.
- Replay-state TTL: 65,000 ms.
- No mitigation in this cohort.
- D0: persistence disabled.
- D2: AOF `appendfsync everysec`.
- D3: AOF `appendfsync always`.
- D1 is excluded from this confirmatory cohort.
- F1: Redis SIGKILL and restart of the same container/storage.

## Trial sequence

1. Create a trial-isolated environment and configure Redis treatment.
2. Submit a valid DPoP proof and record Redis and HTTP ACK evidence.
3. Wait the assigned ACK-to-fault interval.
4. SIGKILL Redis and restart it.
5. Inspect replay-state evidence after recovery.
6. Submit the exact same serialized proof while it remains within its validity period.
7. Classify the outcome using the O1–O5 oracle.
8. Record event-ledger evidence and cleanup status.

## Interpretation boundary

The study measures process-crash/restart behavior with the same storage and configuration. It does not establish durability under power loss, host/kernel failure, or physical-storage failure.
