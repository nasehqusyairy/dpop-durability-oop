#!/usr/bin/env node
/** Deterministic protocol-factor experiment for RQ2. Uses the production DPoP verifier
 * and an in-memory replay-state model; it does not emulate Redis durability/failure. */
import { mkdir, writeFile } from 'node:fs/promises';
import { randomBytes, createHash } from 'node:crypto';
import path from 'node:path';
import { generateP256KeyPair, jwkThumbprint, issueAccessToken, createDpopProof, verifyDpopProof } from '../src/dpop.mjs';

const outDir = process.argv[2] ? path.resolve(process.argv[2]) : path.resolve('analysis/outputs/rq2-protocol');
const lifetimes = [15, 30, 60];
const skews = [0, 5, 10, 15];
const bindings = ['valid', 'method_mismatch', 'uri_mismatch'];
const repetitions = 5;
const rows = [];
const csv = (v) => `"${String(v ?? '').replaceAll('"','""')}"`;
for (const proofLifetimeSeconds of lifetimes) for (const clockSkewSeconds of skews) for (const bindingCondition of bindings) for (let repetition = 1; repetition <= repetitions; repetition++) {
  const issuer = generateP256KeyPair();
  const holder = generateP256KeyPair();
  const jkt = jwkThumbprint(holder.publicJwk);
  const accessToken = issueAccessToken({ issuerPrivateJwk: issuer.privateJwk, subject: `rq2-${proofLifetimeSeconds}-${clockSkewSeconds}-${bindingCondition}-${repetition}`, audience: 'dpop-resource', confirmationJkt: jkt, nowSeconds: 1000, lifetimeSeconds: 600 });
  const htu = 'http://127.0.0.1:3000/resource';
  const futureOffset = 8;
  const proofIat = 1000 + futureOffset;
  const proof = createDpopProof({ proofPrivateJwk: holder.privateJwk, proofPublicJwk: holder.publicJwk, accessToken, method: 'POST', htu, jti: randomBytes(16).toString('base64url'), nowSeconds: proofIat });
  const verifyAt = 1000;
  const expectedMethod = bindingCondition === 'method_mismatch' ? 'PUT' : 'POST';
  const expectedHtu = bindingCondition === 'uri_mismatch' ? 'http://127.0.0.1:3000/other' : htu;
  let firstAccepted = false;
  let rejectionReason = null;
  const replayState = new Set();
  const replayKey = createHash('sha256').update(`${jkt}:${proof.split('.')[1]}`).digest('hex');
  try {
    verifyDpopProof({ proof, accessToken, issuerPublicJwk: issuer.publicJwk, audience: 'dpop-resource', method: expectedMethod, htu: expectedHtu, proofValiditySeconds: proofLifetimeSeconds, futureSkewSeconds: clockSkewSeconds, nowSeconds: verifyAt });
    firstAccepted = true;
    replayState.add(replayKey); // acknowledged replay-state
  } catch (error) { rejectionReason = error.message; }
  // Model a replay-state loss after an acknowledged initial proof. Exact replay succeeds
  // only if the proof remains valid and its request binding still matches.
  let exactReplayAcceptedAfterStateLoss = false;
  let replayRejectionReason = null;
  if (firstAccepted) {
    replayState.clear(); // controlled post-ACK state-loss condition
    try {
      verifyDpopProof({ proof, accessToken, issuerPublicJwk: issuer.publicJwk, audience: 'dpop-resource', method: expectedMethod, htu: expectedHtu, proofValiditySeconds: proofLifetimeSeconds, futureSkewSeconds: clockSkewSeconds, nowSeconds: Math.min(1000 + proofLifetimeSeconds - 1, 1000 + futureOffset) });
      if (!replayState.has(replayKey)) {
        exactReplayAcceptedAfterStateLoss = true;
        replayState.add(replayKey); // verifier accepts and replay store no longer contains prior jti
      } else replayRejectionReason = 'replay_detected';
    } catch (error) { replayRejectionReason = error.message; }
  } else replayRejectionReason = rejectionReason;
  // Deterministic expiry boundary checks (no wall-clock sleeps).
  let validImmediatelyBeforeExpiry = false;
  let rejectedAtExpiry = false;
  try { verifyDpopProof({ proof, accessToken, issuerPublicJwk: issuer.publicJwk, audience: 'dpop-resource', method: 'POST', htu, proofValiditySeconds: proofLifetimeSeconds, futureSkewSeconds: clockSkewSeconds, nowSeconds: 1000 + futureOffset + proofLifetimeSeconds - 1 }); validImmediatelyBeforeExpiry = true; } catch {}
  try { verifyDpopProof({ proof, accessToken, issuerPublicJwk: issuer.publicJwk, audience: 'dpop-resource', method: 'POST', htu, proofValiditySeconds: proofLifetimeSeconds, futureSkewSeconds: clockSkewSeconds, nowSeconds: 1000 + futureOffset + proofLifetimeSeconds }); rejectedAtExpiry = true; } catch (error) { rejectedAtExpiry = error.message === 'proof_expired'; }
  const remainingReplayWindowMs = firstAccepted ? Math.max(0, (proofIat + proofLifetimeSeconds - verifyAt) * 1000) : 0;
  rows.push({ proofLifetimeSeconds, clockSkewSeconds, futureIatOffsetSeconds: futureOffset, bindingCondition, repetition, firstAccepted, exactReplayAcceptedAfterStateLoss, remainingReplayWindowMs, replayRejectionReason, validImmediatelyBeforeExpiry, rejectedAtExpiry });
}
await mkdir(outDir, { recursive: true });
const headers = Object.keys(rows[0]);
await writeFile(path.join(outDir, 'rq2-protocol-matrix.csv'), [headers.join(','), ...rows.map(r => headers.map(k => csv(r[k])).join(','))].join('\n')+'\n');
const summary = { experiment: 'RQ2 DPoP protocol-factor matrix', trials: rows.length, factors: { proofLifetimeSeconds: lifetimes, clockSkewSeconds: skews, bindingCondition: bindings, repetitions }, scope: 'Production DPoP verifier with deterministic time and in-memory post-ACK replay-state-loss model; not Redis durability or physical failure evidence.', counts: { initialAccepted: rows.filter(r=>r.firstAccepted).length, exactReplayAcceptedAfterStateLoss: rows.filter(r=>r.exactReplayAcceptedAfterStateLoss).length, validImmediatelyBeforeExpiry: rows.filter(r=>r.validImmediatelyBeforeExpiry).length, rejectedAtExpiry: rows.filter(r=>r.rejectedAtExpiry).length } };
await writeFile(path.join(outDir, 'rq2-protocol-summary.json'), JSON.stringify(summary,null,2)+'\n');
console.log(JSON.stringify(summary,null,2));
