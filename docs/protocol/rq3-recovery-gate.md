# RQ3 Protocol — Recovery Gate Mitigation

## Frozen cohort

- 80 trials, separate from the primary cohort.
- D0/F1, `none` vs `recovery_gate`.
- ACK-to-fault targets: 100, 500, 2,000, 10,000 ms.
- 10 repetitions per cell.
- Replay-state TTL: 65,000 ms.

## Recovery-gate behavior

The gate closes immediately before F1 and has no automatic timeout/open behavior. It remains closed until Redis readiness, ledger integrity, replay-state restoration/clamping to the original absolute TTL, verification, and gate-open recording are complete. Restoration failure must leave the gate closed.

## Measurements and controls

- In the gate arm, submit a closed-gate probe after Redis recovery and before restoration; expected response: 503 `recovery_not_ready`.
- Measure replay state after Redis restart and again after restoration.
- Submit the exact replay after restoration/gate release.
- Submit a fresh proof with a fresh `jti` and current `iat` as positive control; expected 200 `proof_accepted` and Redis ACK.
- In the no-mitigation arm, measure post-restart state before replay.
- Preserve O4/O5 and deviations.
- RQ3 remains separate from the primary cohort.

## Analysis status

The frozen protocol specifies outcome expectations and controls but does not contain a confirmatory inferential test plan for RQ3. Any statistical comparison in the notebook is therefore labelled exploratory.
