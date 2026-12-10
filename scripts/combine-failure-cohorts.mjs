#!/usr/bin/env node
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [primaryId, extensionId, outputArg] = process.argv.slice(2);
if (!primaryId || !extensionId) throw new Error('Usage: node scripts/combine-failure-cohorts.mjs PRIMARY_RUN_ID EXTENSION_RUN_ID');
const safe = (id) => /^run-[a-z0-9-]{10,50}$/.test(id);
if (!safe(primaryId) || !safe(extensionId)) throw new Error('Invalid run ID');
const runDir = (id) => path.join(ROOT, 'results', id);
const primaryManifest = JSON.parse(await readFile(path.join(runDir(primaryId), 'manifest.json'), 'utf8'));
const primaryValidation = JSON.parse(await readFile(path.join(runDir(primaryId), 'validation/dataset-validation.json'), 'utf8'));
const extensionManifest = JSON.parse(await readFile(path.join(runDir(extensionId), 'manifest.json'), 'utf8'));
const extensionValidation = JSON.parse(await readFile(path.join(runDir(extensionId), 'validation/dataset-validation.json'), 'utf8'));
if (!primaryValidation.valid || !extensionValidation.valid) throw new Error('Both source runs must have valid dataset-validation reports');
if (primaryManifest.profile !== 'full' || primaryManifest.status !== 'COMPLETE' || primaryManifest.plannedTrials !== 120) throw new Error('Primary run must be the complete frozen 120-trial F1 cohort');
if (extensionManifest.profile !== 'failure-matrix' || extensionManifest.status !== 'COMPLETE' || extensionManifest.plannedTrials !== 240) throw new Error('Extension run must be the complete 240-trial F2/F4 cohort');
const primaryCsv = await readFile(path.join(runDir(primaryId), 'raw/dataset.csv'), 'utf8');
const extensionCsv = await readFile(path.join(runDir(extensionId), 'raw/dataset.csv'), 'utf8');
const [primaryHeader, ...primaryRows] = primaryCsv.trimEnd().split('\n');
const [extensionHeader, ...extensionRows] = extensionCsv.trimEnd().split('\n');
if (primaryHeader !== extensionHeader) throw new Error('Dataset CSV schemas differ; refusing to combine');
const primaryJsonl = await readFile(path.join(runDir(primaryId), 'raw/trials.jsonl'), 'utf8');
const extensionJsonl = await readFile(path.join(runDir(extensionId), 'raw/trials.jsonl'), 'utf8');
const records = [...primaryJsonl.trim().split('\n'), ...extensionJsonl.trim().split('\n')].filter(Boolean).map((line) => JSON.parse(line));
const ids = new Set();
for (const row of records) { const key = `${row.runId}:${row.trialId}`; if (ids.has(key)) throw new Error(`Duplicate run/trial identity: ${key}`); ids.add(key); }
const outputRelative = outputArg ?? 'analysis/outputs/failure-model-comparison';
const outputDir = path.resolve(ROOT, outputRelative);
const outputsRoot = path.resolve(ROOT, 'analysis/outputs');
if (!outputDir.startsWith(`${outputsRoot}${path.sep}`)) throw new Error('Combined dataset output must stay inside analysis/outputs/');
await mkdir(outputsRoot, { recursive: true });
await mkdir(outputDir, { recursive: false, mode: 0o700 });
const csv = [primaryHeader, ...primaryRows, ...extensionRows].join('\n') + '\n';
const jsonl = records.map((row) => JSON.stringify(row)).join('\n') + '\n';
const manifest = {
  schemaVersion: 1,
  title: 'DPoP replay-state durability across F1/F2/F4 failure cohorts',
  generatedAtUtc: new Date().toISOString(),
  sourceRuns: { F1: primaryId, F2_F4: extensionId },
  trialCount: records.length,
  failureModelCounts: Object.fromEntries(['F1', 'F2', 'F4'].map((model) => [model, records.filter((row) => row.factors.failureModel === model).length])),
  interpretation: 'F2 is a LazyFS unsynced-write-loss proxy, not physical power failure. F4 is a single primary/replica asynchronous replication and manual-promotion experiment, not Redis Sentinel/Cluster.',
  csvSha256: createHash('sha256').update(csv).digest('hex'),
  jsonlSha256: createHash('sha256').update(jsonl).digest('hex'),
  outputDirectory: path.relative(ROOT, outputDir),
};
for (const [name, content] of [['combined-failure-model-dataset.csv', csv], ['combined-failure-model-dataset.jsonl', jsonl], ['combined-failure-model-manifest.json', JSON.stringify(manifest, null, 2) + '\n']]) {
  await writeFile(path.join(outputDir, name), content, { flag: 'wx', mode: 0o600 });
}
console.log(JSON.stringify(manifest, null, 2));
