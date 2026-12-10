import path from 'node:path';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { validateRunDataset } from '../dataset.mjs';

/** A validated reference to the immutable source runs and dataset projection of one treatment. */
export class TreatmentDataset {
  constructor({ root = process.cwd(), treatmentId, datasets, treatmentRecord, metadata = {} }) {
    Object.assign(this, {
      root,
      treatmentId,
      datasets,
      treatmentRecord,
      ...metadata,
    });
    this.datasetPath = treatmentRecord?.datasetPath;
    this.trialCount = treatmentRecord?.trialCount;
    this.validated = false;
  }

  async validate() {
    // First validate every canonical source run referenced by this treatment.
    for (const dataset of this.datasets) {
      const sourceDir = path.join(this.root, 'results', dataset.runId);
      const sourceValidation = await validateRunDataset(sourceDir);
      if (!sourceValidation.valid) throw new Error(`${this.treatmentId}: source run ${dataset.runId} failed validation`);
    }

    // Then verify the treatment-scoped projection and its integrity hashes.
    if (this.datasetPath) {
      const manifestPath = path.join(this.root, this.datasetPath, 'manifest.json');
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
      const jsonl = await readFile(path.join(this.root, this.datasetPath, 'trials.jsonl'));
      const csv = await readFile(path.join(this.root, this.datasetPath, 'dataset.csv'));
      const hash = (value) => createHash('sha256').update(value).digest('hex');
      const expectedTrials = this.datasets.reduce(
        (sum, item) => sum + (item.expectedTrials ?? 0),
        0,
      );

      const valid = manifest.treatmentId === this.treatmentId
        && manifest.trialCount === this.trialCount
        && (!expectedTrials || expectedTrials === manifest.trialCount)
        && manifest.jsonlSha256 === hash(jsonl)
        && manifest.csvSha256 === hash(csv);

      if (!valid) {
        throw new Error(`${this.treatmentId}: treatment dataset manifest/count mismatch`);
      }
    }

    this.validated = true;
    return this;
  }

  toJSON() {
    return {
      treatmentId: this.treatmentId,
      datasets: this.datasets,
      datasetPath: this.datasetPath,
      trialCount: this.trialCount,
      treatmentRecord: this.treatmentRecord?.recordPath,
      validated: this.validated,
    };
  }
}
