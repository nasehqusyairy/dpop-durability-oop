import { restoreFromLedger, remainingReplayTtlMs } from '../recovery-gate.mjs';

/** Coordinates ledger-backed replay-state restoration while the resource gate remains closed. */
export class RecoveryGateInstrument {
  static restore(options) { return restoreFromLedger(options); }
  static remainingTtl(expiresAtUnixMs, nowUnixMs) { return remainingReplayTtlMs(expiresAtUnixMs, nowUnixMs); }
}
