import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Ledger, verifyLedgerText } from '../src/ledger.mjs';

test('ledger appends synchronously, chains events, and verifies integrity', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dpop-ledger-'));
  try {
    const ledger = await new Ledger(path.join(dir, 'ledger.jsonl')).open();
    const first = await ledger.append({ experimentId: 'test-exp', trialId: 'trial-000001', eventType: 'created' });
    const second = await ledger.append({ experimentId: 'test-exp', trialId: 'trial-000001', eventType: 'closed' });
    await ledger.close();
    const text = await readFile(path.join(dir, 'ledger.jsonl'), 'utf8');
    const checked = verifyLedgerText(text);
    assert.equal(checked.valid, true);
    assert.equal(checked.events.length, 2);
    assert.equal(second.previousEventHash, first.eventHash);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
