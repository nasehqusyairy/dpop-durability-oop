import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const exec = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('RQ3 workflow check is read-only and validates an 80-trial matrix', async () => {
  const { stdout } = await exec('node', ['scripts/rq3-workflow.mjs', 'check'], { cwd: ROOT, timeout: 10_000 });
  const output = JSON.parse(stdout);
  assert.equal(output.status, 'READY_FOR_USER_REVIEW');
  assert.equal(output.plannedTrials, 80);
  assert.equal(output.checkOnly, true);
  assert.equal(output.noFilesWritten, true);
  assert.deepEqual(output.configErrors, []);
  assert.deepEqual(output.matrixErrors, []);
});
