# RQ3 Mitigation Protocol V2 — Frozen

Status: frozen protocol; execution authorization remains separate. Protocol revision: V2, post-restoration state snapshot measurement.

- 80 randomized trials: D0/F1, mitigation none vs recovery_gate, ACK-to-fault 100/500/2000/10000 ms, 10 repetitions each.
- Gate closes immediately before F1. No automatic timeout/open. It remains closed until Redis is ready, ledger integrity passes, replay state is restored/clamped to the original absolute TTL and verified, and the gate-open event is recorded. Any restoration error aborts fail-closed.
- Closed-gate probe: after Redis recovery and before restoration, submit the same proof; expected 503 `recovery_not_ready`.
- State is measured immediately after Redis restart (before restore) and again after ledger restoration; classification uses the post-restoration/pre-replay snapshot for recovery_gate. The no-mitigation arm uses the post-restart/pre-replay snapshot.
- Exact replay is submitted after restoration/gate release.
- Positive control: submit a new proof with a fresh `jti` and current `iat` after replay; expected 200 `proof_accepted` and Redis ACK.
- Preserve O4/O5 and all deviations. RQ3 remains a separate dataset. F1 is process crash/restart only.

Execution authorization phrase: `AUTHORIZE 80 RQ3 MITIGATION TRIALS`.
