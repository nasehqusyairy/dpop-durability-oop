import { createHash, randomBytes } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { DockerInstrument } from './instruments/DockerInstrument.mjs';
import { LedgerInstrument } from './instruments/LedgerInstrument.mjs';
import { RedisInstrument } from './instruments/RedisInstrument.mjs';
import { DPoPInstrument } from './instruments/DPoPInstrument.mjs';
import { ResourceServerInstrument } from './instruments/ResourceServerInstrument.mjs';
import { configHash } from './config.mjs';
import { LazyFSInstrument } from './instruments/LazyFSInstrument.mjs';
import { RecoveryGateProcedure } from './trials/RecoveryGateProcedure.mjs';
import { TrialCleanupProcedure } from './trials/TrialCleanupProcedure.mjs';
import { classifyReplayOutcome } from './oracle.mjs';
import {
  sleepUntil, requestProof, inspectReplayState, validateRestorationEvidence,
  waitRedis, waitRedisRole, waitReplicaReady, replicationOffset,
  FAILOVER_REDIS_COMMAND_TIMEOUT_MS,
} from './trials/TrialReadiness.mjs';


// Mengembalikan waktu jam dinding (wall clock) saat ini dalam string format ISO-8601 UTC.
const wallNow = () => new Date().toISOString();

/**
 * Mengeksekusi satu unit trial eksperimen secara penuh dan terisolasi:
 * 1. Menyiapkan kontainer Docker Redis terisolasi dengan konfigurasi durabilitas target.
 * 2. Membangkitkan pasangan kunci kriptografi P-256, DPoP proof, dan DPoP-bound access token.
 * 3. Menjalankan resource server HTTP lokal dan mengirimkan request proof awal (memverifikasi Redis ACK).
 * 4. Menunggu interval waktu delta ACK-to-fault yang ditentukan matriks.
 * 5. Menginjeksikan kegagalan F1 (process crash), F2 (LazyFS unsynced-write-loss proxy), atau F4 (primary/replica failover).
 * 6. Jika mitigasi recovery_gate aktif: menutup gerbang, menguji probe tertutup, memulihkan state dari ledger, membuka gerbang.
 * 7. Mengirimkan exact replay DPoP proof yang sama dan mengklasifikasikan hasilnya via Oracle (O1/O2/O3/O4/O5).
 * 8. Mengirimkan kontrol positif (fresh legitimate proof).
 * 9. Membersihkan infrastruktur container & network, serta mencatat hasil ke result.json dan ledger.jsonl.
 * @param {object} params Parameter eksekusi trial.
 * @returns {Promise<object>} Hasil eksekusi trial (result object).
 */
export async function runTrial({ config, trial, runId, rootDir, failureProcedure, smoke = false }) {
  const runDir = path.join(rootDir, 'results', runId);
  const trialDir = path.join(runDir, 'trials', trial.trialId);
  await mkdir(trialDir, { recursive: true, mode: 0o700 });
  const ledger = await new LedgerInstrument(path.join(runDir, 'ledger.jsonl')).open();
  const event = (eventType, details = {}) => ledger.append({
    experimentId: config.experimentId,
    trialId: trial.trialId,
    eventType,
    durability: trial.durability,
    failureModel: trial.failureModel,
    mitigation: trial.mitigation,
    replicaLagMode: trial.replicaLagMode ?? 'none',
    replayDelayMs: trial.replayDelayMs ?? 0,
    proofValidityMs: trial.proofValidityMs ?? config.profile.proofValidityMs,
    targetDeltaMs: trial.ackToFaultMs,
    ...details,
  });

  const startedAt = wallNow();
  let redisInfra;
  let replicaInfra = null;
  let replicaRedis = null;
  let failoverEvidence = null;
  const redisInfras = [];
  let lazyfs = null;
  let lazyfsFaultPostconditions = null;
  let redis;
  let serverRedis;
  let resource;
  let result;
  let cleanupStatus = 'not_started';
  let firstAckNs;
  let gateClosedNs = null;
  let gateOpenedNs = null;
  let restartRequestedNs = null;
  let replayKey;
  let proofHash;
  let acceptanceAck = null;
  let preFaultStatePresent = null;
  let executionStage = 'trial_initialization';
  try {
    await event('trial_initialized', { smoke });
    await event('configuration_validated', { configHash: configHash(config) });
    let dataDirOverride;
    if (trial.failureModel === 'F2') {
      lazyfs = new LazyFSInstrument({ rootDir: runDir, trialId: trial.trialId, role: 'fault' });
      const lazyfsIdentity = await lazyfs.start();
      dataDirOverride = lazyfsIdentity.mountDir;
      await event('lazyfs_mounted', { lazyfs: lazyfsIdentity });
    }
    redisInfra = new DockerInstrument({
      experimentId: config.experimentId,
      trialId: trial.trialId,
      runId,
      rootDir: runDir,
      dataDirOverride,
      durability: trial.durability,
      image: config.redis.image,
      treatment: config.redisTreatments?.[trial.durability],
      allowTestingTreatment: config.purpose === 'integration-smoke',
    });
    redisInfras.push(redisInfra);
    const identity = await redisInfra.start();
    await event('infrastructure_created', { infrastructure: identity });
    redis = new RedisInstrument({ port: identity.port });
    const treatment = config.redisTreatments[trial.durability];
    const preFaultRedisState = await waitRedis(redis, config.redis.version, trial.durability, treatment);
    await event('redis_ready', { redisVersion: preFaultRedisState.version, redisImage: config.redis.image, redisSettings: preFaultRedisState.settings, port: identity.port });
    if (trial.failureModel === 'F4') {
      replicaInfra = new DockerInstrument({
        experimentId: config.experimentId,
        trialId: trial.trialId,
        runId,
        rootDir: runDir,
        dataDirOverride: path.join(runDir, 'trials', trial.trialId, 'redis-replica-data'),
        containerSuffix: 'replica',
        durability: trial.durability,
        image: config.redis.image,
        treatment,
        allowTestingTreatment: config.purpose === 'integration-smoke',
        networkNameOverride: redisInfra.networkName,
        replicaOf: { host: redisInfra.name, port: 6379 },
      });
      redisInfras.push(replicaInfra);
      const replicaIdentity = await replicaInfra.start();
      replicaRedis = new RedisInstrument({ port: replicaIdentity.port, timeoutMs: FAILOVER_REDIS_COMMAND_TIMEOUT_MS });
      const replicaReady = await waitReplicaReady(replicaRedis);
      await event('redis_replica_ready', { infrastructure: replicaIdentity, replication: replicaReady });
      if (trial.replicaLagMode === 'disconnect_before_ack') {
        const detached = await replicaRedis.command('REPLICAOF', 'NO', 'ONE');
        if (detached !== 'OK') throw new Error(`Replica detach failed: ${detached}`);
        await event('replica_lag_injection_started', {
          mode: trial.replicaLagMode,
          command: 'REPLICAOF NO ONE',
          interpretation: 'controlled replication disconnection before acknowledged primary write',
        });
      }
    }

    const issuer = DPoPInstrument.generateKeyPair();
    const holder = DPoPInstrument.generateKeyPair();
    const thumbprint = DPoPInstrument.thumbprint(holder.publicJwk);
    const token = DPoPInstrument.issueAccessToken({ issuerPrivateJwk: issuer.privateJwk, subject: trial.trialId, audience: 'dpop-resource', confirmationJkt: thumbprint });
    const jti = randomBytes(16).toString('base64url');
    const initialPort = await getFreePort();
    const expectedHtu = `http://127.0.0.1:${initialPort}/resource`;
    const proofIatSeconds = Math.floor(Date.now() / 1000);
    const proofValidityMs = trial.proofValidityMs ?? config.profile.proofValidityMs;
    const futureSkewSeconds = trial.futureSkewSeconds ?? config.profile.futureSkewSeconds ?? 0;
    const proof = DPoPInstrument.createProof({ proofPrivateJwk: holder.privateJwk, proofPublicJwk: holder.publicJwk, accessToken: token, method: 'POST', htu: expectedHtu, jti, nowSeconds: proofIatSeconds });
    proofHash = createHash('sha256').update(proof, 'ascii').digest('hex');
    serverRedis = new RedisInstrument({ port: identity.port });
    resource = ResourceServerInstrument.create({ redis: serverRedis, issuerPublicJwk: issuer.publicJwk, proofValiditySeconds: proofValidityMs / 1000, futureSkewSeconds, replayTtlMs: trial.replayStateTtlMs, gateInitiallyOpen: true });
    const address = await resource.listen(initialPort);
    await event('proof_created', { proofIdHash: proofHash, proofIat: proofIatSeconds, accessTokenExpSeconds: 600, algorithm: 'ES256' });

    const firstRequestId = `${trial.trialId}-first`;
    executionStage = 'first_proof_request';
    const first = await requestProof({ address, token, proof, requestId: firstRequestId });
    firstAckNs = BigInt(first.responseNs);
    if (first.status !== 200 || !first.redisAck || !first.replayKeyHash) {
      throw new Error(`First proof was not acknowledged (status=${first.status}, redisAck=${first.redisAck})`);
    }
    replayKey = first.replayKeyHash;
    acceptanceAck = { redisAck: first.redisAck, httpAck: true };
    await event('http_acceptance_ack', {
      requestId: firstRequestId,
      redisAck: first.redisAck,
      httpAck: true,
      status: first.status,
      proofIdHash: proofHash,
      replayKeyHash: DPoPInstrument.hash(replayKey),
      replayKey,
      ackMonotonicNs: first.responseNs,
      ackLatencyNs: first.latencyNs,
      dpopVerificationLatencyNs: first.verificationLatencyNs,
      redisWriteLatencyNs: first.redisWriteLatencyNs,
    });
    executionStage = 'pre_fault_state_inspection';
    const beforeFaultValue = await redis.get(replayKey);
    const replayExpiry = await redis.pttlAndTime(replayKey);
    const beforeFaultPttl = replayExpiry.ttlMs;
    preFaultStatePresent = beforeFaultValue === '1';
    await event('pre_fault_state_inspection', {
      keyPresent: beforeFaultValue === '1',
      pttlMs: beforeFaultPttl,
      replayKey,
      redisTimeSampledAtMs: replayExpiry.sampledAtMs,
      replayKeyExpiresAtUnixMs: replayExpiry.expiresAtMs,
    });
    if (beforeFaultValue !== '1' || beforeFaultPttl < 1) throw new Error('Replay state absent or TTL invalid before fault');

    const deadline = firstAckNs + BigInt(Math.round(trial.ackToFaultMs * 1_000_000));
    await sleepUntil(deadline);
    const faultContext = {
      config, trial, runId, runDir, trialDir, event, firstAckNs,
      resource, redisInfra, redisInfras, redis, serverRedis, replicaRedis, replicaInfra,
      lazyfs, treatment, replicationOffset, waitRedis, waitRedisRole,
      failoverCommandTimeoutMs: FAILOVER_REDIS_COMMAND_TIMEOUT_MS,
      executionStage, gateClosedNs, restartRequestedNs, failoverEvidence,
      lazyfsFaultPostconditions,
    };
    if (!failureProcedure) throw new Error(`No treatment procedure supplied for ${trial.failureModel}`);
    if (failureProcedure.failureModel !== trial.failureModel) throw new Error(`Treatment procedure ${failureProcedure.failureModel} does not match trial failure model ${trial.failureModel}`);
    await failureProcedure.prepareFault?.(faultContext);
    const faultRequestedNs = process.hrtime.bigint();
    faultContext.faultRequestedNs = faultRequestedNs;
    await event('fault_requested', {
      faultRequestedMonotonicNs: faultRequestedNs.toString(),
      actualAckToFaultMs: Number(faultRequestedNs - firstAckNs) / 1e6,
    });
    if (trial.mitigation === 'recovery_gate') {
      resource.setGate(false);
      gateClosedNs = process.hrtime.bigint();
      faultContext.gateClosedNs = gateClosedNs;
      await event('recovery_gate_closed', { gateClosedMonotonicNs: gateClosedNs.toString(), reason: 'redis_fault_recovery' });
    }
    await failureProcedure.execute(faultContext);
    const faultCompletedNs = faultContext.faultCompletedNs;
    executionStage = faultContext.executionStage;
    restartRequestedNs = faultContext.restartRequestedNs;
    failoverEvidence = faultContext.failoverEvidence;
    lazyfsFaultPostconditions = faultContext.lazyfsFaultPostconditions;
    redisInfra = faultContext.redisInfra;
    lazyfs = faultContext.lazyfs;
    if (trial.failureModel === 'F1') {
      restartRequestedNs = process.hrtime.bigint();
      await event('redis_restart_requested', { restartMonotonicNs: restartRequestedNs.toString() });
    }
    if (trial.failureModel === 'F1') {
      const restartedIdentity = await redisInfra.restart();
      redis.port = restartedIdentity.port;
      serverRedis.port = restartedIdentity.port;
      await event('redis_restarted', { containerId: restartedIdentity.containerId, loopbackPort: restartedIdentity.port });
    }
    const recoveredRedisState = await waitRedis(redis, config.redis.version, trial.durability, treatment);
    const recoveryReadyNs = process.hrtime.bigint();
    const proofAgeAtRecoveryMs = Date.now() - proofIatSeconds * 1000;
    await event('recovery_ready', { recoveryReadyMonotonicNs: recoveryReadyNs.toString(), recoveryDurationMs: Number(recoveryReadyNs - restartRequestedNs) / 1e6, serviceDowntimeMs: Number(recoveryReadyNs - faultRequestedNs) / 1e6, proofAgeAtRecoveryMs, redisVersion: recoveredRedisState.version, redisSettings: recoveredRedisState.settings });

    // Snapshot the Redis state immediately after restart, before ledger restoration.
    // This is diagnostic evidence only; for RQ3 classification we use the post-restoration snapshot.
    const stateAfterRedisRestart = await inspectReplayState(redis, replayKey);
    await event('recovered_state_inspection', {
      keyPresent: stateAfterRedisRestart.keyPresent,
      valuePresent: stateAfterRedisRestart.valuePresent,
      pttlMs: stateAfterRedisRestart.pttlMs,
      phase: 'after_redis_restart_before_restoration',
    });
    let recoveryGateProbe = null;
    let gateProbeResults = [];
    let restorationDurationMs = null;
    let stateAfterRestoration = stateAfterRedisRestart;
    if (trial.mitigation === 'recovery_gate') {
      const recovery = await new RecoveryGateProcedure().execute({
        trial, address, token, proof, event, ledgerPath: path.join(runDir, 'ledger.jsonl'),
        redis, resource, replayKey, requestProof, inspectReplayState, validateRestorationEvidence,
      });
      recoveryGateProbe = recovery.recoveryGateProbe;
      gateProbeResults = recovery.gateProbeResults;
      restorationDurationMs = recovery.restorationDurationMs;
      stateAfterRestoration = recovery.stateAfterRestoration;
      gateOpenedNs = recovery.gateOpenedNs;
    }

    // Optional temporal replay delay for the RQ2 outage-exposure cohort.
    const replayDelayMs = Number(trial.replayDelayMs ?? 0);
    if (!Number.isFinite(replayDelayMs) || replayDelayMs < 0) throw new Error(`Invalid replayDelayMs: ${trial.replayDelayMs}`);
    if (replayDelayMs > 0) {
      await event('temporal_replay_delay_started', { replayDelayMs });
      await new Promise((resolve) => setTimeout(resolve, replayDelayMs));
      await event('temporal_replay_delay_completed', { replayDelayMs });
    }
    // Classification evidence is the state immediately before exact replay.
    const replayStateSnapshot = await inspectReplayState(redis, replayKey);
    const replayRequestId = `${trial.trialId}-replay`;
    const replay = await requestProof({ address, token, proof, requestId: replayRequestId });
    const replaySentNs = BigInt(replay.responseNs) - BigInt(replay.latencyNs);
    const proofAgeAtReplayMs = Date.now() - proofIatSeconds * 1000;
    const classification = classifyReplayOutcome({
      response: replay,
      recoveredStatePresent: replayStateSnapshot.keyPresent,
      proofAgeAtReplayMs,
      proofValidityMs,
    });
    const { oracle } = classification;
    await event('replay_response', {
      requestId: replayRequestId,
      proofIdHash: proofHash,
      responseStatus: replay.status,
      responseReason: replay.body.reason,
      oracle,
      classificationReason: classification.reason,
      replayMonotonicNs: replaySentNs.toString(),
      replayResponseMonotonicNs: replay.responseNs,
      redisAck: replay.redisAck,
      proofAgeAtReplayMs,
      replayStateBeforeReplay: replayStateSnapshot.keyPresent,
      pttlBeforeReplayMs: replayStateSnapshot.pttlMs,
      replayStateSnapshotPhase: trial.mitigation === 'recovery_gate' ? 'after_ledger_restoration' : 'after_redis_restart_no_restoration',
    });

    // Paired positive control: a fresh, unique proof should succeed once recovery is complete.
    const freshControlJti = randomBytes(16).toString('base64url');
    const freshControlProof = DPoPInstrument.createProof({
      proofPrivateJwk: holder.privateJwk,
      proofPublicJwk: holder.publicJwk,
      accessToken: token,
      method: 'POST',
      htu: expectedHtu,
      jti: freshControlJti,
      nowSeconds: Math.floor(Date.now() / 1000),
    });
    const freshControlHash = createHash('sha256').update(freshControlProof, 'ascii').digest('hex');
    const freshControlRequestId = `${trial.trialId}-fresh-control`;
    const freshControl = await requestProof({ address, token, proof: freshControlProof, requestId: freshControlRequestId });
    const freshControlPassed = freshControl.status === 200 && freshControl.redisAck && freshControl.body.reason === 'proof_accepted';
    await event('fresh_legitimate_control_response', {
      requestId: freshControlRequestId,
      proofIdHash: freshControlHash,
      responseStatus: freshControl.status,
      responseReason: freshControl.body.reason,
      redisAck: freshControl.redisAck,
      passed: freshControlPassed,
    });
    result = {
      schemaVersion: 1,
      experimentId: config.experimentId,
      runId,
      trialId: trial.trialId,
      status: classification.status,
      oracle,
      classificationReason: classification.reason,
      timingToleranceMs: config.confirmatory?.timingToleranceMs ?? config.pilot?.timingToleranceMs ?? null,
      timingDeviation: (config.confirmatory?.timingToleranceMs ?? config.pilot?.timingToleranceMs) != null ? Math.abs(Number(faultRequestedNs - firstAckNs) / 1e6 - trial.ackToFaultMs) > (config.confirmatory?.timingToleranceMs ?? config.pilot?.timingToleranceMs) : null,
      factors: trial,
      proofIdHash: proofHash,
      redisAck: true,
      httpAck: true,
      preFaultStatePresent: beforeFaultValue === '1',
      recoveredStatePresent: replayStateSnapshot.keyPresent,
      stateAfterRedisRestartPresent: stateAfterRedisRestart.keyPresent,
      stateAfterRestorationPresent: stateAfterRestoration.keyPresent,
      stateAfterRedisRestartPttlMs: stateAfterRedisRestart.pttlMs,
      stateAfterRestorationPttlMs: stateAfterRestoration.pttlMs,
      replayStateSnapshotPhase: trial.mitigation === 'recovery_gate' ? 'after_ledger_restoration' : 'after_redis_restart_no_restoration',
      replayStatus: replay.status,
      replayReason: replay.body.reason,
      replayStatePttlMs: replayStateSnapshot.pttlMs,
      recoveryGateProbe: recoveryGateProbe ? { status: recoveryGateProbe.status, reason: recoveryGateProbe.body.reason, latencyNs: recoveryGateProbe.latencyNs, passed: recoveryGateProbe.status === 503 && recoveryGateProbe.body.reason === 'recovery_not_ready' } : null,
      gateProbeCount: gateProbeResults.length,
      gateProbe503Count: gateProbeResults.filter((item) => item.status === 503 && item.reason === 'recovery_not_ready').length,
      gateProbeLatenciesNs: gateProbeResults.map((item) => item.latencyNs),
      restorationDurationMs,
      freshControlLatencyNs: freshControl.latencyNs,
      freshLegitimateControl: { status: freshControl.status, reason: freshControl.body.reason, redisAck: freshControl.redisAck, passed: freshControlPassed },
      actualAckToFaultMs: Number(faultRequestedNs - firstAckNs) / 1e6,
      proofValidityMs,
      futureSkewSeconds,
      replayDelayMs: Number(trial.replayDelayMs ?? 0),
      proofAgeAtRecoveryMs,
      proofAgeAtReplayMs: Date.now() - proofIatSeconds * 1000,
      firstRequestLatencyNs: first.latencyNs,
      firstVerificationLatencyNs: first.verificationLatencyNs,
      firstRedisWriteLatencyNs: first.redisWriteLatencyNs,
      replayRequestLatencyNs: replay.latencyNs,
      replayVerificationLatencyNs: replay.verificationLatencyNs,
      faultCompletionMs: Number(faultCompletedNs - faultRequestedNs) / 1e6,
      recoveryDurationMs: Number(recoveryReadyNs - restartRequestedNs) / 1e6,
      serviceDowntimeMs: Number(recoveryReadyNs - faultRequestedNs) / 1e6,
      acknowledgedReplayStateLost: beforeFaultValue === '1' && !stateAfterRedisRestart.keyPresent,
      replicationLagBytes: failoverEvidence && Number.isFinite(failoverEvidence.primaryAtFault.masterReplOffset) && Number.isFinite(failoverEvidence.replicaAtFault.slaveReplOffset) ? Math.max(0, failoverEvidence.primaryAtFault.masterReplOffset - failoverEvidence.replicaAtFault.slaveReplOffset) : null,
      lazyfsFaultPostconditions,
      failoverEvidence,
      recoveryGateDurationMs: gateClosedNs && gateOpenedNs ? Number(gateOpenedNs - gateClosedNs) / 1e6 : null,
      startedAt,
      finishedAt: wallNow(),
      dataIntegrity: 'REPLAY_STATE_OBSERVED; FULL_MEDIA_INTEGRITY_NOT_ASSESSED',
      smoke,
    };
    await event('trial_classified', { oracle, trialStatus: result.status, classificationReason: classification.reason });
  } catch (error) {
    result = {
      schemaVersion: 1,
      experimentId: config.experimentId,
      runId,
      trialId: trial.trialId,
      status: 'INFRA_FAILURE',
      oracle: 'O4',
      factors: trial,
      proofIdHash: proofHash ?? null,
      ...(acceptanceAck ?? {}),
      ...(preFaultStatePresent === null ? {} : { preFaultStatePresent }),
      errorStage: executionStage,
      errorCode: safeErrorCode(error),
      errorDetail: safeErrorDetail(error),
      startedAt,
      finishedAt: wallNow(),
      smoke,
    };
    await event('trial_infrastructure_failure', { errorStage: executionStage, errorCode: result.errorCode, errorDetail: result.errorDetail }).catch(() => {});
  } finally {
    result = await new TrialCleanupProcedure().execute({
      resource, redisInfras, trialDir, trial, event, lazyfs, cleanupStatus,
      result, ledger, lazyfsFaultPostconditions, safeErrorCode, wallNow,
    });
  }
  return result;
}

/**
 * Mengelompokkan kesalahan infrastruktur ke dalam kode error yang standar dan aman.
 * @param {any} error Objek error.
 * @returns {string} Kode error ringkas.
 */
function safeErrorCode(error) {
  const text = safeErrorDetail(error).toLowerCase();
  if (text.includes('network') && text.includes('not found')) return 'docker_network_not_found';
  if (text.includes('permission denied')) return 'permission_denied';
  if (text.includes('no space left')) return 'disk_full';
  if (text.includes('refusing')) return 'safety_refusal';
  if (text.includes('timeout')) return 'timeout';
  if (text.includes('version mismatch')) return 'redis_version_mismatch';
  if (text.includes('config mismatch')) return 'redis_config_mismatch';
  return 'infrastructure_error';
}

/**
 * Mengekstrak dan merapikan pesan detail error agar aman, tidak berlebihan, dan terpotong maksimal 300 karakter.
 * @param {any} error Objek error.
 * @returns {string} Cuplikan pesan error yang bersih.
 */
function safeErrorDetail(error) {
  const raw = String(error?.stderr || error?.message || 'unknown_error').trim();
  const lines = raw.split('\n').filter(Boolean);
  const excerpt = lines.length > 2 ? `${lines[0]} | ${lines.at(-1)}` : lines.join(' | ');
  return (excerpt || 'unknown_error').replace(/\s+/g, ' ').slice(0, 300);
}

/**
 * Mencari port TCP loopback (127.0.0.1) lokal yang belum terpakai secara dinamis.
 * @returns {Promise<number>} Nomor port yang tersedia.
 */
async function getFreePort() {
  const net = await import('node:net');
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}
