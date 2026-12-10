#!/usr/bin/env node
import { DPoPDurabilityExperiment } from '../src/DPoPDurabilityExperiment.mjs';

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log('Run `npm run preflight` first, then `./run-all`. The workflow asks once for [Y/n] approval and executes 1,170 planned trials.');
} else try {
  process.exitCode = await new DPoPDurabilityExperiment().main();
} catch (error) {
  console.error(`\n[RUN-ALL STOPPED] ${error.message}`);
  console.error('Existing run directories and evidence were retained. No automatic cleanup or resume was attempted.');
  process.exitCode = 1;
}
