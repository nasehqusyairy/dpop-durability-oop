# F4 Promotion Observability and Timeout Amendment

Date: 2026-11-30
Status: implementation amendment; requires F4 integration smoke verification before confirmatory execution.

## Motivation

The 240-trial F2/F4 cohort contained 14 O4 outcomes, all in F4. Their ledgers consistently reached `redis_failover_promotion_requested` after the primary process was stopped, but did not record `redis_failover_promoted`. The captured error was `Redis command timeout` with the prior Redis client default of 2,000 ms.

## Implementation change

- The F4 replica Redis client uses an explicit 10,000 ms command timeout.
- The promotion request records the configured timeout in the append-only ledger.
- The `REPLICAOF NO ONE` response is recorded as `redis_failover_promotion_response`.
- Promotion is not considered successful until `INFO replication` reports `role:master`.
- The normal Redis version and durability readiness checks still run after role verification.
- Infrastructure failure ledger events now include execution stage, error code, and sanitized error detail.

## Scope and interpretation

This amendment does not change the F4 treatment definition (asynchronous primary/replica replication with manual promotion), Redis durability treatments, trial matrix, ACK-to-fault intervals, or outcome oracle. It changes the bounded operational timeout and makes promotion evidence explicit. The timeout value is part of the implementation version and must be retained in the run's source commit/hash and logs.

## Required verification

Before running the 240-trial extension, run the F4 one-trial integration smoke and verify all of the following: `redis_failover_promotion_requested`, `redis_failover_promotion_response` with `OK`, `redis_failover_promoted`, and `INFO replication` role `master`. If any condition fails, preserve the smoke run and do not authorize the full extension.
