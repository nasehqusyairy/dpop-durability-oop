import { Ledger, verifyLedgerText } from '../ledger.mjs';

/** Owns append-only experiment evidence and exposes the corresponding verifier. */
export class LedgerInstrument extends Ledger {
  static verify(text) { return verifyLedgerText(text); }
}
