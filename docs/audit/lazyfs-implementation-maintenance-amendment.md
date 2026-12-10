# LazyFS implementation maintenance amendment

Date: 2026-11-30

## Change

The F2/F4 extension configuration now pins LazyFS commit
`b85ac4ba2a182e083e248a3af6a86b1045f4fbb0` instead of
`045a0b3a1126725e693934e29d3ba15e08cc39ec`.

The revised source adds a graceful shutdown command for the LazyFS fault
worker and updates the libpcache build script for CMake 4 compatibility.

## Scope boundary

This is an implementation/build maintenance revision only. It does not change:

- the `lazyfs::clear-cache` command or its intended unsynced-write-loss proxy;
- Redis version or durability treatments;
- ACK-to-fault intervals, repetitions, TTL, proof profile, or trial matrix;
- the F2 interpretation boundary (not physical power loss);
- the F4 topology or failover procedure.

The new implementation identity is included in the extension config hash and
therefore in the explicit 240-trial execution authorization. The F2 smoke
must complete and pass dataset validation before the extension gate can
authorize confirmatory collection. Any F2 smoke failure stops `run-all`
before the 120/240/80-trial cohorts begin.

This record documents source provenance; it does not itself authorize
confirmatory execution.
