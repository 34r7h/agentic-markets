// Rebuilds the exact result released for oracle-2's ScorePay jobs, which settled before results were published
// (commit c69151d). Each job's delivery is the epoch attestation oracle-2 resold from deployments/oracle-2-epochs.json;
// the checker's verdict is recomputed from the pool; a candidate counts only if its keccak256 equals the resultHash
// the release transaction signed. Writes deployments/scorepay-proofs.json for the board's recheck.
//   node scripts/recover-proofs.mjs
import fs from 'node:fs';
import path from 'node:path';
import { keccak256, stringToHex } from 'viem';
import { DEPLOYMENTS } from '../src/config.js';
import { twapTick } from '../workers/oracle.js';

const DIR = path.dirname(DEPLOYMENTS);
const big = (_k, v) => (typeof v === 'bigint' ? v.toString() : v);
const epochs = JSON.parse(fs.readFileSync(path.join(DIR, 'oracle-2-epochs.json'), 'utf8'));
const jobs = fs.readFileSync(path.join(DIR, 'sepolia-scorepay.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  .filter((r) => r.seller === 'oracle-2.leashed.eth' && r.resultHash && !r.result);
const file = path.join(DIR, 'scorepay-proofs.json');
const out = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { proofs: {} };
for (const r of jobs) {
  let found = null;
  for (const d of Object.values(epochs)) {
    const truthTick = await twapTick({ window: Number(d.message.window), blockNumber: BigInt(d.message.blockNumber) });
    for (let age = 0; age < 5000 && !found; age++) {
      const stale = age > 10 ? Math.floor((age - 10) / 5) : 0;
      if (Math.max(0, 100 - stale) !== r.score) continue;
      const verdict = { score: r.score, truthTick, attestedTick: d.message.twapTick, gapBps: 0, age, reasons: stale ? [`attestation is ${age} blocks old`] : [] };
      const result = JSON.stringify({ job: r.job, delivery: d, verdict }, big);
      if (keccak256(stringToHex(result)) === r.resultHash.toLowerCase()) found = result;
    }
    if (found) break;
  }
  console.log(`${r.releaseTx} score ${r.score}: ${found ? 'rebuilt, hash matches' : 'no preimage found'}`);
  if (found) out.proofs[r.releaseTx.toLowerCase()] = found;
}
fs.writeFileSync(file, `${JSON.stringify(out, null, 1)}\n`);
