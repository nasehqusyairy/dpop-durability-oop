#!/usr/bin/env bash
# Fresh, guarded confirmatory + RQ3 V2 execution and integrity audit.
set -Eeuo pipefail
ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"
export LAZYFS_SOURCE="${LAZYFS_SOURCE:-$HOME/.local/src/lazyfs-dpop-clean-shutdown}"
LOG_DIR="$ROOT/logs"
mkdir -p "$LOG_DIR" "$ROOT/results"
# Serialize workflow invocations; the lock is released automatically on exit.
command -v flock >/dev/null 2>&1 || { echo "[STOP] flock is required for run-all concurrency protection" >&2; exit 1; }
exec 9>"$ROOT/results/.run-all.lock"
flock -n 9 || { echo "[STOP] Another run-all process holds results/.run-all.lock" >&2; exit 1; }
STAMP="$(date -u +%Y%m%dT%H%M%S%NZ)"
export RUN_ALL_STAMP="$STAMP"
RUN_ALL_START_EPOCH_MS="$(date +%s%3N)"
export RUN_ALL_START_EPOCH_MS
LOG="$LOG_DIR/run-all-$STAMP.log"
exec > >(tee -a "$LOG") 2>&1
trap 'rc=$?; echo "[STOP] run-all failed at line ${LINENO} (exit ${rc}). Artifacts retained; inspect $LOG. No automatic cleanup or resume was attempted."; exit "$rc"' ERR

# Menghentikan eksekusi skrip dengan pesan kegagalan jika terjadi error.
# Mempertahankan log dan artefak yang sudah ada tanpa melakukan cleanup otomatis.
fail(){ echo "[STOP] $*"; echo "Artifacts/logs retained. No automatic cleanup or resume is attempted."; exit 1; }

# Mencetak header tahapan eksekusi beserta timestamp ISO-8601 agar progres mudah dipantau.
step(){ echo; echo "================================================================"; echo "[$(date -Is)] $*"; echo "================================================================"; }

run_research_matrix() {
  local config="$1" label="$2" auth run_id
  auth="results/research-matrix-authorization-${label}-${STAMP}.json"
  node --input-type=module - "$config" "$auth" <<'NODE'
import { readFile, writeFile } from 'node:fs/promises';
import { loadConfig } from './src/config.mjs';
import { buildMatrix } from './src/matrix.mjs';
const configPath = process.argv[2];
const authPath = process.argv[3];
const { config, hash } = await loadConfig(configPath);
const matrix = buildMatrix(config, { seed: config.matrix.randomizationSeed });
const authorization = {
  authorizationStatus: 'EXECUTION_AUTHORIZED',
  executionAuthorized: true,
  profile: 'research-matrix',
  experimentId: config.experimentId,
  configHash: hash,
  matrixHash: matrix.matrixHash,
  plannedTrials: matrix.plannedTrials,
  authorizedAtUtc: new Date().toISOString(),
  authorizationBasis: 'User approved a fresh end-to-end run including the explicitly documented additional RQ cohorts.',
};
await writeFile(authPath, JSON.stringify(authorization, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ experimentId: config.experimentId, plannedTrials: matrix.plannedTrials, authorization: authPath }));
NODE
  npm run runner -- run --profile research-matrix --config "$config" --authorization "$auth"
  run_id="$(node - "$config" "$RUN_ALL_START_EPOCH_MS" <<'NODE'
const fs=require('node:fs'),path=require('node:path');
const config=JSON.parse(fs.readFileSync(process.argv[2]));
const started=Number(process.argv[3]);
const root='results', matches=[];
for(const d of fs.readdirSync(root,{withFileTypes:true})) if(d.isDirectory()&&d.name.startsWith('run-')) {
  try {
    const m=JSON.parse(fs.readFileSync(path.join(root,d.name,'manifest.json')));
    if(m.experimentId===config.experimentId && m.profile==='research-matrix' && m.status==='COMPLETE' && Date.parse(m.startedAt)>=started) matches.push({id:d.name,t:Date.parse(m.startedAt)});
  } catch {}
}
matches.sort((a,b)=>a.t-b.t);
if(matches.length!==1){console.error(`Expected exactly one complete ${config.experimentId} run, found ${matches.length}`);process.exit(2)}
console.log(matches[0].id);
NODE
)" || fail "Unable to identify completed research cohort $label"
  node bin/experiment-runner.mjs validate-dataset --run "$run_id"
  echo "$label run ID: $run_id"
}

step "Confirmatory fresh-run preflight"
# Existing run directories are immutable evidence. New run IDs and combined
# analysis output are scoped to this invocation; no previous result is overwritten.
echo "Existing results are retained. Workflow outputs use this invocation stamp: $STAMP. New run selection is bounded by RUN_ALL_START_EPOCH_MS=$RUN_ALL_START_EPOCH_MS."
node --version
npm --version
docker version

step "Verify pinned LazyFS source, FUSE host, Redis image, and container isolation"
node --input-type=module <<'NODE'
import { execFileSync } from 'node:child_process';
import { accessSync, constants, readFileSync } from 'node:fs';
import { resolveLazyfsPaths, LAZYFS_COMMIT } from './src/lazyfs.mjs';

const { source, binary } = resolveLazyfsPaths();
const git = (args) => execFileSync('git', ['-C', source, ...args], { encoding: 'utf8' }).trim();
const commit = git(['rev-parse', 'HEAD']);
const dirty = git(['status', '--porcelain=v1']);
if (commit !== LAZYFS_COMMIT) throw new Error(`LazyFS commit mismatch: expected ${LAZYFS_COMMIT}, got ${commit}`);
if (dirty) throw new Error(`LazyFS working tree is dirty:\\n${dirty}`);
accessSync(binary, constants.X_OK);
execFileSync('fusermount3', ['-V'], { stdio: 'ignore' });
execFileSync('mountpoint', ['--version'], { stdio: 'ignore' });
accessSync('/dev/fuse', constants.R_OK | constants.W_OK);
const fuseConf = readFileSync('/etc/fuse.conf', 'utf8');
const hasUserAllowOther = fuseConf
  .split('\n')
  .some((line) => line.trim() === 'user_allow_other');
if (!hasUserAllowOther) {
  throw new Error('/etc/fuse.conf must contain an uncommented user_allow_other line for the allow_root mount');
}
console.log(JSON.stringify({ lazyfsSource: source, lazyfsBinary: binary, lazyfsCommit: commit, workingTree: 'clean', fuse: 'ready' }, null, 2));
NODE
docker image inspect 'redis@sha256:7b1753b4c5ad8458906c272a8132b8c15f5557b000379eb115fb239706a384b7' >/dev/null \
  || fail "Pinned Redis 7.4.12 image is not present locally; pull/verify it before run-all."
ACTIVE_TRIAL_CONTAINERS="$(docker ps --format '{{.Names}}' | grep -E '^(dpop-|trial-)' || true)"
[[ -z "$ACTIVE_TRIAL_CONTAINERS" ]] || fail "Active experiment containers detected; inspect them manually before run-all: $ACTIVE_TRIAL_CONTAINERS"

step "Record host environment and baseline diagnostics"
bash scripts/environment-audit.sh

step "Run complete test suite"
npm test

step "RQ2 temporal/protocol factor matrix — deterministic verifier experiment"
RQ2_OUTPUT="analysis/outputs/rq2-protocol-$STAMP"
node scripts/rq2-protocol-matrix.mjs "$RQ2_OUTPUT"

step "Primary RQ1/RQ2 frozen gate dry-run"
npm run confirmatory:dry-run

step "Validate F2/F4 extension config against current implementation pin"
npm run runner -- validate --config configs/confirmatory/failure-model-extension-f2-f4.json

step "F2 integration preflight — LazyFS unsynced-write-loss proxy (one smoke trial)"
npm run runner -- run --profile smoke --config configs/f2-smoke.json
F2_SMOKE="$(node - <<'NODE'
const fs=require('fs'),path=require('path'); const root='results'; const a=[];
for(const d of fs.readdirSync(root,{withFileTypes:true})) if(d.isDirectory()&&d.name.startsWith('run-')) { try { const m=JSON.parse(fs.readFileSync(path.join(root,d.name,'manifest.json'))); if(m.experimentId==='dpop-redis-durability'&&m.profile==='smoke'&&m.status==='COMPLETE'&&Date.parse(m.startedAt)>=Number(process.env.RUN_ALL_START_EPOCH_MS)) a.push({id:d.name,t:Date.parse(m.startedAt)}); } catch {} }
a.sort((x,y)=>x.t-y.t); if(!a.length){console.error('F2 smoke run not complete');process.exit(2)} console.log(a.at(-1).id);
NODE
)" || fail "F2 integration smoke did not complete"
node bin/experiment-runner.mjs validate-dataset --run "$F2_SMOKE"

step "F4 integration preflight — Redis primary/replica failover (one smoke trial)"
npm run runner -- run --profile smoke --config configs/f4-smoke.json
F4_SMOKE="$(node - <<'NODE'
const fs=require('fs'),path=require('path'); const root='results'; const a=[];
for(const d of fs.readdirSync(root,{withFileTypes:true})) if(d.isDirectory()&&d.name.startsWith('run-')) { try { const m=JSON.parse(fs.readFileSync(path.join(root,d.name,'manifest.json'))); if(m.experimentId==='dpop-redis-durability-f4-smoke'&&m.profile==='smoke'&&m.status==='COMPLETE'&&Date.parse(m.startedAt)>=Number(process.env.RUN_ALL_START_EPOCH_MS)) a.push({id:d.name,t:Date.parse(m.startedAt)}); } catch {} }
a.sort((x,y)=>x.t-y.t); if(!a.length){console.error('F4 smoke run not complete');process.exit(2)} console.log(a.at(-1).id);
NODE
)" || fail "F4 integration smoke did not complete"
node bin/experiment-runner.mjs validate-dataset --run "$F4_SMOKE"

step "F4 controlled replica-disconnection smoke — require measured nonzero offset gap"
npm run runner -- run --profile smoke --config configs/f4-lag-smoke.json
F4_LAG_SMOKE="$(node - <<'NODE'
const fs=require('fs'),path=require('path'); const root='results'; const a=[];
for(const d of fs.readdirSync(root,{withFileTypes:true})) if(d.isDirectory()&&d.name.startsWith('run-')) { try { const m=JSON.parse(fs.readFileSync(path.join(root,d.name,'manifest.json'))); if(m.experimentId==='dpop-redis-durability-f4-lag-smoke'&&m.profile==='smoke'&&m.status==='COMPLETE'&&Date.parse(m.startedAt)>=Number(process.env.RUN_ALL_START_EPOCH_MS)) a.push({id:d.name,t:Date.parse(m.startedAt)}); } catch {} }
a.sort((x,y)=>x.t-y.t); if(a.length!==1){console.error('Expected exactly one complete F4 lag smoke; found',a.length);process.exit(2)} console.log(a[0].id);
NODE
)" || fail "F4 controlled-lag smoke did not complete"
node bin/experiment-runner.mjs validate-dataset --run "$F4_LAG_SMOKE"
node - "$F4_LAG_SMOKE" <<'NODE'
const fs=require('fs'),path=require('path'); const run=process.argv[2];
const rows=fs.readFileSync(path.join('results',run,'raw','trials.jsonl'),'utf8').trim().split('\\n').map(JSON.parse);
const gap=rows[0]?.replicationLagBytes;
if (!(Number.isFinite(gap) && gap>0)) { console.error('F4 lag smoke did not produce measured nonzero replicationLagBytes:',gap); process.exit(2); }
console.log(JSON.stringify({runId:run,replicationLagBytes:gap,trialStatus:rows[0]?.status}));
NODE

step "RQ2 temporal replay-delay smoke"
npm run runner -- run --profile smoke --config configs/rq2-temporal-smoke.json
RQ2_SMOKE="$(node - <<'NODE'
const fs=require('fs'),path=require('path'); const root='results'; const a=[];
for(const d of fs.readdirSync(root,{withFileTypes:true})) if(d.isDirectory()&&d.name.startsWith('run-')) { try { const m=JSON.parse(fs.readFileSync(path.join(root,d.name,'manifest.json'))); if(m.experimentId==='dpop-rq2-temporal-smoke'&&m.profile==='smoke'&&m.status==='COMPLETE'&&Date.parse(m.startedAt)>=Number(process.env.RUN_ALL_START_EPOCH_MS)) a.push({id:d.name,t:Date.parse(m.startedAt)}); } catch {} }
a.sort((x,y)=>x.t-y.t); if(a.length!==1){console.error('Expected exactly one complete RQ2 temporal smoke; found',a.length);process.exit(2)} console.log(a[0].id);
NODE
)" || fail "RQ2 temporal smoke did not complete"
node bin/experiment-runner.mjs validate-dataset --run "$RQ2_SMOKE"

step "Primary RQ1/RQ2 execution — explicit authorization required"
npm run confirmatory:execute
PRIMARY_RUN="$(node - <<'NODE'
const fs=require('fs'),path=require('path');
const root='results'; let matches=[];
for(const d of fs.readdirSync(root,{withFileTypes:true})) if(d.isDirectory()&&d.name.startsWith('run-')) {
 const p=path.join(root,d.name,'manifest.json'); if(!fs.existsSync(p)) continue;
 try {const m=JSON.parse(fs.readFileSync(p)); if(m.profile==='full'&&m.plannedTrials===120&&m.status==='COMPLETE'&&Date.parse(m.startedAt||0)>=Number(process.env.RUN_ALL_START_EPOCH_MS)) matches.push({id:d.name,t:Date.parse(m.startedAt||0)});}catch{}
}
matches.sort((a,b)=>a.t-b.t); if(matches.length!==1){console.error('Expected exactly one complete primary 120-trial run; found',matches.length);process.exit(2);} console.log(matches[0].id);
NODE
)" || fail "Unable to identify a unique complete primary run"
echo "Primary run ID: $PRIMARY_RUN"

step "F2/F4 extension readiness and explicit execution authorization"
node scripts/failure-matrix-gate.mjs check
FAILURE_MATRIX_AUTH="results/failure-matrix-execution-authorization-$STAMP.json"
[[ ! -e "$FAILURE_MATRIX_AUTH" ]] || fail "Authorization artifact already exists: $FAILURE_MATRIX_AUTH"
node scripts/failure-matrix-gate.mjs authorize "$FAILURE_MATRIX_AUTH"
node bin/experiment-runner.mjs run --profile failure-matrix \
  --config configs/confirmatory/failure-model-extension-f2-f4.json \
  --authorization "$FAILURE_MATRIX_AUTH"
EXTENSION_RUN="$(node - <<'NODE'
const fs=require('fs'),path=require('path'); const root='results'; const a=[];
for(const d of fs.readdirSync(root,{withFileTypes:true})) if(d.isDirectory()&&d.name.startsWith('run-')) { try { const m=JSON.parse(fs.readFileSync(path.join(root,d.name,'manifest.json'))); if(m.profile==='failure-matrix'&&m.plannedTrials===240&&m.status==='COMPLETE'&&Date.parse(m.startedAt)>=Number(process.env.RUN_ALL_START_EPOCH_MS)) a.push({id:d.name,t:Date.parse(m.startedAt)}); } catch {} }
a.sort((x,y)=>x.t-y.t); if(a.length!==1){console.error('Expected exactly one complete 240-trial F2/F4 extension; found',a.length);process.exit(2)} console.log(a[0].id);
NODE
)" || fail "Unable to identify a unique complete F2/F4 extension run"
echo "F2/F4 extension run ID: $EXTENSION_RUN"
node bin/experiment-runner.mjs validate-dataset --run "$EXTENSION_RUN"

step "Build combined F1/F2/F4 analysis dataset"
COMBINED_OUTPUT="analysis/outputs/failure-model-comparison-$STAMP"
node scripts/combine-failure-cohorts.mjs "$PRIMARY_RUN" "$EXTENSION_RUN" "$COMBINED_OUTPUT"

step "RQ3 V2 readiness check"
npm run rq3:workflow -- check

step "RQ3 five-probe fail-closed smoke"
npm run runner -- run --profile smoke --config configs/rq3-gate-probe-smoke.json
RQ3_SMOKE="$(node - <<'NODE'
const fs=require('fs'),path=require('path'); const root='results'; const a=[];
for(const d of fs.readdirSync(root,{withFileTypes:true})) if(d.isDirectory()&&d.name.startsWith('run-')) { try { const m=JSON.parse(fs.readFileSync(path.join(root,d.name,'manifest.json'))); if(m.experimentId==='dpop-rq3-gate-probe-smoke'&&m.profile==='smoke'&&m.status==='COMPLETE'&&Date.parse(m.startedAt)>=Number(process.env.RUN_ALL_START_EPOCH_MS)) a.push({id:d.name,t:Date.parse(m.startedAt)}); } catch {} }
a.sort((x,y)=>x.t-y.t); if(a.length!==1){console.error('Expected exactly one complete RQ3 gate-probe smoke; found',a.length);process.exit(2)} console.log(a[0].id);
NODE
)" || fail "RQ3 gate-probe smoke did not complete"
node bin/experiment-runner.mjs validate-dataset --run "$RQ3_SMOKE"
node - "$RQ3_SMOKE" <<'NODE'
const fs=require('fs'),path=require('path'); const run=process.argv[2];
const rows=fs.readFileSync(path.join('results',run,'raw','trials.jsonl'),'utf8').trim().split('\\n').map(JSON.parse);
const r=rows[0];
if (r?.gateProbeCount!==5 || r?.gateProbe503Count!==5) { console.error('RQ3 gate smoke failed five-probe 503 assertion:',r?.gateProbeCount,r?.gateProbe503Count); process.exit(2); }
console.log(JSON.stringify({runId:run,gateProbeCount:r.gateProbeCount,gateProbe503Count:r.gateProbe503Count}));
NODE

step "RQ3 V2 execution authorization — explicit authorization required"
RQ3_AUTH="results/rq3-v2-verified-execution-authorization-$STAMP.json"
[[ ! -e "$RQ3_AUTH" ]] || fail "RQ3 authorization artifact already exists: $RQ3_AUTH"
npm run rq3:workflow -- authorize "$RQ3_AUTH"

step "Execute RQ3 V2 mitigation cohort — 80 trials"
npm run runner -- run --profile rq3 \
  --config configs/confirmatory/rq3-mitigation-v2-frozen.json \
  --authorization "$RQ3_AUTH"

RQ3_RUN="$(node - <<'NODE'
const fs=require('fs'),path=require('path');
const root='results'; let matches=[];
for(const d of fs.readdirSync(root,{withFileTypes:true})) if(d.isDirectory()&&d.name.startsWith('run-')) {
 const p=path.join(root,d.name,'manifest.json'); if(!fs.existsSync(p)) continue;
 try {const m=JSON.parse(fs.readFileSync(p)); if(m.profile==='rq3'&&m.plannedTrials===80&&m.status==='COMPLETE'&&Date.parse(m.startedAt||0)>=Number(process.env.RUN_ALL_START_EPOCH_MS)) matches.push({id:d.name,t:Date.parse(m.startedAt||0)});}catch{}
}
matches.sort((a,b)=>a.t-b.t); if(matches.length!==1){console.error('Expected exactly one complete RQ3 80-trial run; found',matches.length);process.exit(2);} console.log(matches[0].id);
NODE
)" || fail "Unable to identify a unique complete RQ3 run"
echo "RQ3 run ID: $RQ3_RUN"

step "Independent dataset validations"
node bin/experiment-runner.mjs validate-dataset --run "$PRIMARY_RUN"
node bin/experiment-runner.mjs validate-dataset --run "$RQ3_RUN"

step "Final integrity audit and collection closure"
FINAL_AUDIT="docs/audit/rq3-workflow-final-audit-$STAMP.json"
npm run rq3:workflow -- audit "$PRIMARY_RUN" "$RQ3_RUN" "$FINAL_AUDIT"

step "Additional RQ1 F2 intermediate ACK-to-fault window refinement — 120 trials"
run_research_matrix "configs/confirmatory/rq1-f2-window-refinement.json" "rq1-f2-window"

step "Additional RQ1 F4 controlled replica disconnection/lag cohort — 240 trials"
run_research_matrix "configs/confirmatory/rq1-f4-controlled-replica-lag.json" "rq1-f4-lag"

step "Additional RQ2 temporal exact-replay exposure cohort — 210 trials"
run_research_matrix "configs/confirmatory/rq2-temporal-replay-exposure.json" "rq2-temporal"

step "Additional RQ3 D0/D3 no-gate versus ledger-gate factorial cohort — 160 trials"
run_research_matrix "configs/confirmatory/rq3-mitigation-factorial-d0-d3.json" "rq3-factorial"

step "run-all completed"
echo "Primary F1 run:   $PRIMARY_RUN"
echo "F2/F4 run:        $EXTENSION_RUN"
echo "RQ3 run:          $RQ3_RUN"
echo "Combined dataset: $COMBINED_OUTPUT/"
echo "Audit report: $FINAL_AUDIT"
echo "Log: $LOG"
echo "Note: PASS is structural/evidence audit only; statistical inference remains statistical analysis."
