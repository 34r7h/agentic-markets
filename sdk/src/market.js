// The market: a buyer reads the sellers live under the parent name, picks one for a job on service, reputation and
// price, pays it into escrow under its own cap, takes the seller's delivery, checks it in code, and releases the
// escrow with the score the check computed. The release writes that score to the seller's ERC-8004 reputation.
import fs from 'node:fs';
import path from 'node:path';
import { keccak256, stringToHex } from 'viem';
import { REPO, publicClient as pub } from './config.js';
import { fleetState, liveLabels, reputationOf, resolveAgent } from './fleet.js';
import { escrowOf, pay, release } from './leash.js';

export const MARKET_LOG = path.join(REPO, 'deployments', 'sepolia-market.jsonl');
const big = (_k, v) => (typeof v === 'bigint' ? v.toString() : v);

/**
 * The worker a seller runs: workers/<label>.js when the seller has its own strategy (oracle-2 resells an epoch
 * attestation), else the service's worker by the label's base (oracle-3 runs oracle's).
 */
export async function workerFor(label) {
  for (const f of [label, label.replace(/-\d+$/, '')].map((b) => new URL(`../workers/${b}.js`, import.meta.url))) {
    if (fs.existsSync(f)) return import(f.href);
  }
  return null;
}

/** The buyer's check for a seller's service: always the service's own worker, never one the seller ships. */
export async function checkerFor(label) {
  const f = new URL(`../workers/${label.replace(/-\d+$/, '')}.js`, import.meta.url);
  return fs.existsSync(f) ? (await import(f.href)).check : null;
}

/** Every seller live on chain right now with its records and reputation, read fresh. */
export async function sellers() {
  const fleet = fleetState().agents || {};
  const out = [];
  for (const label of await liveLabels()) {
    const r = await resolveAgent(`${label}.${fleetState().parent.name}`);
    const rep = r.agentId ? await reputationOf(r.agentId) : { count: 0n, average: 0 };
    out.push({
      label, name: r.name, agentId: r.agentId, verified: r.verified, service: r.service, price: r.price,
      priceValue: r.price ? Number(r.price.split(' ')[0]) : null, jobs: Number(rep.count), reputation: rep.average,
      worker: !!(await workerFor(label)), keyFile: fleet[label]?.agentKeyFile,
    });
  }
  return out;
}

/**
 * What one point of a seller's reputation costs at `price` USDC: the market's one ranking rule, used by the auction's
 * judge, choose and hireByScore. An unrated seller counts as 50, so a newcomer can beat a proven poor one.
 */
export const costPerPoint = (price, s) => price / Math.max(s.jobs ? s.reputation : 50, 1);

/** Cheapest point of reputation first, then the lower price. */
export const byCostPerPoint = (a, b) => costPerPoint(a.priceValue, a) - costPerPoint(b.priceValue, b) || a.priceValue - b.priceValue;

/**
 * The buyer's pick for a job whose service mentions `wants`: names that fail any of the five checks are out, then the
 * lowest price per point of reputation wins, then the lower price.
 */
export function choose(list, wants) {
  const fit = list.filter((s) => s.verified && s.price && s.service && new RegExp(wants, 'i').test(s.service));
  fit.sort(byCostPerPoint);
  return { pick: fit[0] || null, considered: fit.map((s) => ({ name: s.name, reputation: s.jobs ? s.reputation : null, jobs: s.jobs, price: s.price })) };
}

/** The seller serves the job, the buyer checks it, and the verifier releases the escrow with that score. */
export async function settle({ escrowId, seller, job, log = console.log }) {
  const e = await escrowOf(escrowId);
  if (e.status !== 'Funded') throw new Error(`escrow ${escrowId} is ${e.status}, not Funded`);
  const w = await workerFor(seller.label);
  const check = await checkerFor(seller.label);
  const atBlock = await pub.getBlockNumber();
  let delivery = null;
  let error = null;
  try {
    delivery = w ? await w.serve(job.params, { agentKeyFile: seller.keyFile }) : null;
  } catch (err) { error = err.shortMessage || err.message; }
  const verdict = w && check ? await check({ ...job, atBlock }, delivery, { seller: seller.name }) : { score: 0, reasons: [`${seller.name} runs no worker: nothing delivered`] };
  if (error) verdict.reasons.unshift(`worker failed: ${error}`);
  const result = JSON.stringify({ job: { ...job, atBlock }, delivery, verdict }, big);
  log(`check ${seller.name}: ${verdict.score}/100 ${verdict.reasons.join('; ') || 'matches the pool'}`);
  const r = await release({ escrowId, result, score: verdict.score });
  return { delivery, verdict, result, resultHash: keccak256(stringToHex(result)), releaseTx: r.tx, feedbackRecorded: r.feedbackRecorded };
}

/** One whole job: shop, pay, deliver, check, release. Appends the record to deployments/sepolia-market.jsonl. */
export async function hire({ buyer = 'buyer', wants, job, log = console.log }) {
  const list = await sellers();
  const { pick, considered } = choose(list, wants);
  if (!pick) throw new Error(`no verified seller offers "${wants}"`);
  log(`${buyer} picks ${pick.name} (${pick.price}, ${pick.jobs ? `${pick.reputation}/100 over ${pick.jobs} jobs` : 'unrated'}) from ${considered.length}`);
  const amount = pick.price.split(' ')[0];
  const task = `${buyer}->${pick.name}: ${job.title} @${Date.now()}`;
  const p = await pay({ from: buyer, to: pick.name, amount, task });
  if (p.status !== 'paid') throw new Error(`pay ${p.status}: ${p.reason}`);
  log(`paid ${amount} into escrow ${p.escrowId} tx ${p.tx}`);
  const s = await settle({ escrowId: p.escrowId, seller: pick, job, log });
  const rep = await reputationOf(pick.agentId);
  const rec = {
    at: new Date().toISOString(), buyer, wants, job, considered, seller: pick.name, agentId: pick.agentId, price: pick.price,
    payTx: p.tx, escrowId: p.escrowId, score: s.verdict.score, reasons: s.verdict.reasons, resultHash: s.resultHash,
    releaseTx: s.releaseTx, feedbackRecorded: s.feedbackRecorded, reputationAfter: { jobs: Number(rep.count), average: rep.average },
  };
  fs.appendFileSync(MARKET_LOG, `${JSON.stringify(rec, big)}\n`);
  return rec;
}
