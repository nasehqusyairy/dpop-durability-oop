/** Presentation-level factor aliases. Frozen source configs and historical datasets are not rewritten. */
export const DURABILITY_PROFILES = Object.freeze([
  { id: 'D1', sourceId: 'D0', name: 'No persistence', appendonly: 'no', save: [] },
  { id: 'D2', sourceId: 'D2', name: 'AOF everysec', appendonly: 'yes', appendfsync: 'everysec' },
  { id: 'D3', sourceId: 'D3', name: 'AOF always', appendonly: 'yes', appendfsync: 'always' },
]);

export const FAILURE_MODELS = Object.freeze([
  { id: 'F1', sourceId: 'F1', name: 'Redis process crash/restart' },
  { id: 'F2', sourceId: 'F2', name: 'LazyFS unsynced-write-loss proxy' },
  { id: 'F3', sourceId: 'F4', name: 'Redis primary/replica failover' },
]);

export const TREATMENT_CONFIGS = Object.freeze({
  primary: 'configs/confirmatory/primary-rq1-rq2-frozen.json',
  failureExtension: 'configs/confirmatory/failure-model-extension-f2-f4.json',
  f2Refinement: 'configs/confirmatory/rq1-f2-window-refinement.json',
  f3ReplicaLag: 'configs/confirmatory/rq1-f4-controlled-replica-lag.json',
  temporal: 'configs/confirmatory/rq2-temporal-replay-exposure.json',
  rq3Mitigation: 'configs/confirmatory/rq3-mitigation-v2-frozen.json',
  rq3Factorial: 'configs/confirmatory/rq3-mitigation-factorial-d0-d3.json',
});

export const TREATMENT_PLAN = Object.freeze([
  { id: 'T1', name: 'Redis process crash/restart', datasets: [{ config: 'primary', trials: 120 }] },
  { id: 'T2', name: 'LazyFS write-loss proxy', datasets: [{ config: 'failureExtension', factor: 'F2' }, { config: 'f2Refinement', trials: 120 }] },
  { id: 'T3', name: 'Primary/replica failover', datasets: [{ config: 'failureExtension', factor: 'F4' }, { config: 'f3ReplicaLag', trials: 240 }] },
  { id: 'T4', name: 'Temporal replay exposure', datasets: [{ config: 'temporal', trials: 210 }] },
  { id: 'T5', name: 'Ledger-backed recovery gate', datasets: [{ config: 'rq3Mitigation', trials: 80 }, { config: 'rq3Factorial', trials: 160 }] },
]);
