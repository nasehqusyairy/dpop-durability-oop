import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

/** Combines the frozen primary F1 cohort and extension F2/F4 cohort for the comparison dataset. */
export class FailureCohortCombiner {
  constructor(root) { this.root = root; }
  async combine(primaryId, extensionId, outputRelative) {
    const safe = (id) => /^run-[a-z0-9-]{10,50}$/.test(id);
    if (!safe(primaryId) || !safe(extensionId)) throw new Error('Invalid source run ID');
    const runDir = (id) => path.join(this.root, 'results', id);
    const primaryManifest = JSON.parse(await readFile(path.join(runDir(primaryId), 'manifest.json'), 'utf8'));
    const primaryValidation = JSON.parse(await readFile(path.join(runDir(primaryId), 'validation/dataset-validation.json'), 'utf8'));
    const extensionManifest = JSON.parse(await readFile(path.join(runDir(extensionId), 'manifest.json'), 'utf8'));
    const extensionValidation = JSON.parse(await readFile(path.join(runDir(extensionId), 'validation/dataset-validation.json'), 'utf8'));
    if (!primaryValidation.valid || !extensionValidation.valid) throw new Error('Both source runs must have valid dataset-validation reports');
    if (primaryManifest.profile !== 'full' || primaryManifest.status !== 'COMPLETE' || primaryManifest.plannedTrials !== 120) throw new Error('Primary run must be the complete frozen 120-trial F1 cohort');
    if (extensionManifest.profile !== 'failure-matrix' || extensionManifest.status !== 'COMPLETE' || extensionManifest.plannedTrials !== 240) throw new Error('Extension run must be the complete 240-trial F2/F4 cohort');
    const primaryCsv = await readFile(path.join(runDir(primaryId), 'raw/dataset.csv'), 'utf8');
    const extensionCsv = await readFile(path.join(runDir(extensionId), 'raw/dataset.csv'), 'utf8');
    const [header, ...primaryRows] = primaryCsv.trimEnd().split('\n');
    const [extensionHeader, ...extensionRows] = extensionCsv.trimEnd().split('\n');
    if (header !== extensionHeader) throw new Error('Dataset CSV schemas differ; refusing to combine');
    const primaryJsonl = await readFile(path.join(runDir(primaryId), 'raw/trials.jsonl'), 'utf8');
    const extensionJsonl = await readFile(path.join(runDir(extensionId), 'raw/trials.jsonl'), 'utf8');
    const records = [...primaryJsonl.trim().split('\n'), ...extensionJsonl.trim().split('\n')].filter(Boolean).map(JSON.parse);
    const ids = new Set();
    for (const row of records) { const key = `${row.runId}:${row.trialId}`; if (ids.has(key)) throw new Error(`Duplicate run/trial identity: ${key}`); ids.add(key); }
    const outputDir = path.resolve(this.root, outputRelative);
    const outputsRoot = path.resolve(this.root, 'analysis/outputs');
    if (!outputDir.startsWith(`${outputsRoot}${path.sep}`)) throw new Error('Combined dataset output must stay inside analysis/outputs/');
    await mkdir(outputsRoot, { recursive: true }); await mkdir(outputDir, { recursive: false, mode: 0o700 });
    const csv = [header, ...primaryRows, ...extensionRows].join('\n') + '\n';
    const jsonl = records.map((row) => JSON.stringify(row)).join('\n') + '\n';
    const hash = (value) => createHash('sha256').update(value).digest('hex');
    const manifest = { schemaVersion: 1, title: 'DPoP replay-state durability across F1/F2/F4 failure cohorts', generatedAtUtc: new Date().toISOString(), sourceRuns: { F1: primaryId, F2_F4: extensionId }, trialCount: records.length, failureModelCounts: Object.fromEntries(['F1', 'F2', 'F4'].map((model) => [model, records.filter((row) => row.factors.failureModel === model).length])), interpretation: 'F2 is a LazyFS unsynced-write-loss proxy, not physical power failure. F4 is a single primary/replica asynchronous replication and manual-promotion experiment, not Redis Sentinel/Cluster.', csvSha256: hash(csv), jsonlSha256: hash(jsonl), outputDirectory: path.relative(this.root, outputDir) };
    for (const [name, content] of [['combined-failure-model-dataset.csv', csv], ['combined-failure-model-dataset.jsonl', jsonl], ['combined-failure-model-manifest.json', `${JSON.stringify(manifest, null, 2)}\n`]]) await writeFile(path.join(outputDir, name), content, { flag: 'wx', mode: 0o600 });
    return manifest;
  }
}
