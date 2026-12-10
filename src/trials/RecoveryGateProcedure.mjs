import { RecoveryGateInstrument } from '../instruments/RecoveryGateInstrument.mjs';

/** Performs the closed-gate probes, ledger restore, post-restore snapshot and fail-closed evidence check. */
export class RecoveryGateProcedure {
  async execute(c) {
    const gateProbeCount = Number(c.trial.gateProbeCount ?? 1);
    if (!Number.isInteger(gateProbeCount) || gateProbeCount < 1 || gateProbeCount > 100) throw new Error(`Invalid gateProbeCount: ${c.trial.gateProbeCount}`);
    const gateProbeResults = [];
    let recoveryGateProbe = null;
    for (let probeIndex = 1; probeIndex <= gateProbeCount; probeIndex += 1) {
      const requestId = `${c.trial.trialId}-gate-closed-probe-${String(probeIndex).padStart(3, '0')}`;
      const probe = await c.requestProof({ address: c.address, token: c.token, proof: c.proof, requestId });
      if (probeIndex === 1) recoveryGateProbe = probe;
      gateProbeResults.push({ status: probe.status, reason: probe.body.reason, latencyNs: probe.latencyNs });
      await c.event('recovery_gate_closed_probe', {
        requestId, probeIndex, responseStatus: probe.status, responseReason: probe.body.reason,
        responseLatencyNs: probe.latencyNs, expectedStatus: 503, expectedReason: 'recovery_not_ready',
        passed: probe.status === 503 && probe.body.reason === 'recovery_not_ready',
      });
    }
    await c.event('recovery_gate_probe_batch_completed', {
      probeCount: gateProbeResults.length,
      rejected503Count: gateProbeResults.filter((item) => item.status === 503 && item.reason === 'recovery_not_ready').length,
      probeLatenciesNs: gateProbeResults.map((item) => item.latencyNs),
    });

    const restorationStartedNs = process.hrtime.bigint();
    const restoration = await RecoveryGateInstrument.restore({
      ledgerPath: c.ledgerPath, redis: c.redis, gate: c.resource,
      currentTrialId: c.trial.trialId, currentReplayKey: c.replayKey, event: c.event,
    });
    const gateOpenedNs = process.hrtime.bigint();
    const restorationDurationMs = Number(gateOpenedNs - restorationStartedNs) / 1e6;
    const stateAfterRestoration = await c.inspectReplayState(c.redis, c.replayKey);
    await c.event('recovery_state_inspection_after_restore', {
      keyPresent: stateAfterRestoration.keyPresent, valuePresent: stateAfterRestoration.valuePresent,
      pttlMs: stateAfterRestoration.pttlMs, restoredCount: restoration.restoredCount,
      expiredCount: restoration.expiredCount, phase: 'after_ledger_restoration_before_exact_replay',
    });
    const evidence = c.validateRestorationEvidence(restoration, stateAfterRestoration);
    await c.event('recovery_state_evidence_validation', {
      valid: evidence.valid, reason: evidence.reason, restoredCount: restoration.restoredCount,
      keyPresent: stateAfterRestoration.keyPresent, value: stateAfterRestoration.value,
      pttlMs: stateAfterRestoration.pttlMs, phase: 'after_ledger_restoration_before_exact_replay',
    });
    if (!evidence.valid) {
      c.resource.setGate(false);
      await c.event('recovery_gate_closed', { reason: 'post_restore_state_evidence_invalid', details: evidence });
      throw new Error(evidence.reason);
    }
    return { recoveryGateProbe, gateProbeResults, restorationDurationMs, stateAfterRestoration, gateOpenedNs };
  }
}
