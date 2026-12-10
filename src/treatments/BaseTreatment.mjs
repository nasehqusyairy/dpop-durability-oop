import path from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { TreatmentDataset } from './TreatmentDataset.mjs';

const csvCell = (value) => `"${String(value ?? '').replaceAll('"', '""')}"`;
const sha256 = (value) => createHash('sha256').update(value).digest('hex');

const CSV_COLUMNS = [
  'runId', 'trialId', 'status', 'oracle', 'durability', 'failureModel',
  'mitigation', 'ackToFaultMs', 'replayStateTtlMs', 'actualAckToFaultMs',
  'recoveryDurationMs', 'replayStatus', 'recoveredStatePresent',
  'acknowledgedReplayStateLost', 'replicationLagBytes', 'proofValidityMs',
  'replayDelayMs', 'proofAgeAtReplayMs', 'firstVerificationLatencyNs',
  'replayVerificationLatencyNs', 'restorationDurationMs', 'gateProbeCount',
  'gateProbe503Count',
];

/** Shared dataset and matrix operations for all named research treatments. */
export class BaseTreatment {
  constructor({
    root,
    runWorkspace,
    researchAuthorizer,
    failureMatrixAuthorization,
    rq3Workflow,
    stamp,
    startedAtMs,
  }) {
    Object.assign(this, {
      root,
      runWorkspace,
      researchAuthorizer,
      failureMatrixAuthorization,
      rq3Workflow,
      stamp,
      startedAtMs,
    });
  }

  step(title) {
    console.log(`\n${'='.repeat(72)}\n${title}\n${'='.repeat(72)}`);
  }

  result(treatmentId, datasets, treatmentRecord, metadata = {}) {
    return new TreatmentDataset({
      root: this.root,
      treatmentId,
      datasets,
      treatmentRecord,
      ...metadata,
    });
  }

  /** Build an immutable treatment-scoped projection from canonical source runs. */
  async writeTreatmentRecord(treatmentId, datasets, details = {}) {
    const outputDir = path.join(
      this.root,
      'analysis',
      'outputs',
      `treatment-${treatmentId}-${this.stamp}`,
    );
    await mkdir(outputDir, { recursive: false, mode: 0o700 });

    const collectedRows = [];
    const sourceCounts = [];

    for (const source of datasets) {
      const sourcePath = path.join(
        this.root,
        'results',
        source.runId,
        'raw',
        'trials.jsonl',
      );
      const sourceText = await readFile(sourcePath, 'utf8');
      const sourceRows = sourceText
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));

      const selectedRows = source.factorFilter
        ? sourceRows.filter((row) => Object.entries(source.factorFilter)
          .every(([key, value]) => row.factors?.[key] === value))
        : sourceRows;

      if (
        source.expectedTrials !== undefined
        && selectedRows.length !== source.expectedTrials
      ) {
        throw new Error(
          `${treatmentId}: expected ${source.expectedTrials} rows from `
          + `${source.runId}, found ${selectedRows.length}`,
        );
      }

      collectedRows.push(...selectedRows);
      sourceCounts.push({
        runId: source.runId,
        factorFilter: source.factorFilter ?? null,
        expectedTrials: source.expectedTrials ?? selectedRows.length,
        observedTrials: selectedRows.length,
      });
    }

    const identities = new Set();
    for (const row of collectedRows) {
      const identity = `${row.runId}:${row.trialId}`;
      if (identities.has(identity)) {
        throw new Error(`${treatmentId}: duplicate source trial ${identity}`);
      }
      identities.add(identity);
    }

    const jsonl = `${collectedRows.map((row) => JSON.stringify(row)).join('\n')}\n`;
    const csvRows = collectedRows.map((row) => {
      const factors = row.factors ?? {};
      const values = {
        ...row,
        durability: factors.durability,
        failureModel: factors.failureModel,
        mitigation: factors.mitigation,
        ackToFaultMs: factors.ackToFaultMs,
        replayStateTtlMs: factors.replayStateTtlMs,
      };
      return CSV_COLUMNS.map((column) => csvCell(values[column])).join(',');
    });
    const csv = `${CSV_COLUMNS.join(',')}\n${csvRows.join('\n')}\n`;

    const manifest = {
      schemaVersion: 1,
      treatmentId,
      createdAtUtc: new Date().toISOString(),
      trialCount: collectedRows.length,
      sources: sourceCounts,
      aliases: { D1: 'D0', F3: 'F4' },
      jsonlSha256: sha256(jsonl),
      csvSha256: sha256(csv),
      canonicalSourcePolicy:
        'Source run datasets remain immutable; this is a treatment-scoped analysis projection.',
    };

    await writeFile(path.join(outputDir, 'trials.jsonl'), jsonl, {
      flag: 'wx',
      mode: 0o600,
    });
    await writeFile(path.join(outputDir, 'dataset.csv'), csv, {
      flag: 'wx',
      mode: 0o600,
    });
    await writeFile(
      path.join(outputDir, 'manifest.json'),
      `${JSON.stringify(manifest, null, 2)}\n`,
      { flag: 'wx', mode: 0o600 },
    );

    const treatmentDirectory = path.join(this.root, 'results', 'treatments');
    await mkdir(treatmentDirectory, { recursive: true, mode: 0o700 });
    const recordPath = path.join(
      treatmentDirectory,
      `${treatmentId}-${this.stamp}.json`,
    );
    const record = {
      schemaVersion: 1,
      treatmentId,
      createdAtUtc: new Date().toISOString(),
      datasetPath: path.relative(this.root, outputDir),
      datasets: sourceCounts,
      ...details,
    };
    await writeFile(recordPath, `${JSON.stringify(record, null, 2)}\n`, {
      flag: 'wx',
      mode: 0o600,
    });

    return {
      recordPath,
      datasetPath: path.relative(this.root, outputDir),
      trialCount: collectedRows.length,
    };
  }
}
