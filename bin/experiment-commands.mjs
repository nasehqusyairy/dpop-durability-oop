#!/usr/bin/env node
import { runCli } from '../src/experiment/RunDiagnostics.mjs';

try {
  process.exitCode = (await runCli()) ?? 0;
} catch (error) {
  process.stderr.write(`command error: ${error.message}\n`);
  process.exitCode = 1;
}
