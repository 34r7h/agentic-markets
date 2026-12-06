// The leashed exchange: price discovery for agent work. A buyer posts a JOB; sellers answer with BIDs signed by the
// agent key behind their ENS name; the buyer awards by code (5/5 name checks, the bid's signer is that name's agent
// key, then price weighed by ERC-8004 score); the award funds ScorePayEscrow on Sepolia; the winner DELIVERs; the
// buyer's checker scores the delivery, and the release pays the winner score% of the price, refunds the rest to the
// buyer and writes the score to the winner's reputation, all in one transaction.
// Every message is published to the handoff channel `leashed-exchange`, so the whole auction is a public record.
import fs from 'node:fs';
import path from 'node:path';
import { getAddress, keccak256, recoverTypedDataAddress, stringToHex } from 'viem';
import { REPO, chain, keyAccount, publicClient as pub } from './config.js';
import { sellers } from './market.js';
import { fundJob, settleByScore } from './scorepay.js';
import { fleetState } from './fleet.js';

export const CHANNEL = 'leashed-exchange';
export const EXCHANGE_LOG = path.join(REPO, 'deployments', 'sepolia-exchange.jsonl');
const big = (_k, v) => (typeof v === 'bigint' ? v.toString() : v);
const domain = { name: 'leashed-exchange', version: '1', chainId: chain.id };
const BID_TYPES = { Bid: [{ name: 'jobId', type: 'bytes32' }, { name: 'seller', type: 'string' }, { name: 'agentId', type: 'uint256' }, { name: 'priceE6', type: 'uint256' }] };

let lib;
/** Publishes one exchange message to the handoff channel as `carrier`; returns the envelope id or the error. */
export async function publish(carrier, msg) {
  if (!carrier) return null;
  lib ||= await import(process.env.HANDOFF_LIB || path.join(process.env.HOME, '.handoff', 'bin', 'handoff-lib.mjs'));
  const r = await lib.restFetch(`/channels/${CHANNEL}/publish`, { method: 'POST', agentId: carrier, body: { sender: carrier, content: { kind: `exchange.${msg.type}`, text: JSON.stringify(msg, big) } } });
  return r.ok ? (r.body.id || r.body.envelope_id || 'published') : `failed ${r.status}`;
}

export function newJob({ buyer, wants, title, params, maxPriceUsdc, ttlSec = 60 }) {
  const at = Date.now();
  const jobId = keccak256(stringToHex(`${buyer}|${title}|${at}`));
  return { type: 'job', jobId, buyer, wants, title, params, maxPriceE6: Math.round(maxPriceUsdc * 1e6), closesAt: at + ttlSec * 1000, at };
}

/** A seller's bid: its price for the job, signed by the agent key its ENS name was spawned with. */
export async function bid(job, s) {
  const priceE6 = Math.round(Number(s.price.split(' ')[0]) * 1e6);
  const message = { jobId: job.jobId, seller: s.name, agentId: BigInt(s.agentId), priceE6: BigInt(priceE6) };
  const signature = await keyAccount(s.keyFile).signTypedData({ domain, types: BID_TYPES, primaryType: 'Bid', message });
  return { type: 'bid', jobId: job.jobId, seller: s.name, agentId: s.agentId, priceE6, signature };
}

/**
 * The award rule, all code: a bid is out if its name fails a check, its signer is not that name's agent key, its
 * agentId is not the name's, or its price is over the job's max. Among the rest the lowest price per point of
 * reputation wins (unrated counts as 50), so a 95 at 0.5 beats a 40 at 0.3.
 */
export async function judge(job, bids, market) {
  const fleet = fleetState().agents || {};
  const rows = [];
  for (const b of bids) {
    const s = market.find((x) => x.name === b.seller);
    const out = (why) => rows.push({ seller: b.seller, priceE6: b.priceE6, out: why });
    if (!s) { out('not live under the parent name'); continue; }
    if (!s.verified) { out('fails the ENS checks'); continue; }
    if (String(s.agentId) !== String(b.agentId)) { out(`bids as agent ${b.agentId}, the name says ${s.agentId}`); continue; }
    const signer = await recoverTypedDataAddress({ domain, types: BID_TYPES, primaryType: 'Bid', message: { jobId: b.jobId, seller: b.seller, agentId: BigInt(b.agentId), priceE6: BigInt(b.priceE6) }, signature: b.signature });
    const key = Object.values(fleet).find((a) => a.name === b.seller)?.agentKey;
    if (!key || getAddress(signer) !== getAddress(key)) { out(`signed by ${signer}, not ${b.seller}'s agent key`); continue; }
    if (b.priceE6 > job.maxPriceE6) { out(`price ${b.priceE6 / 1e6} over the max ${job.maxPriceE6 / 1e6}`); continue; }
    const rep = s.jobs ? s.reputation : 50;
    rows.push({ seller: b.seller, priceE6: b.priceE6, reputation: s.jobs ? s.reputation : null, jobs: s.jobs, costPerPoint: b.priceE6 / 1e6 / Math.max(rep, 1) });
  }
  const ok = rows.filter((r) => !r.out).sort((a, b) => a.costPerPoint - b.costPerPoint || a.priceE6 - b.priceE6);
  return { winner: ok[0] || null, table: rows };
}

/** One auction end to end. `carrier` is the handoff agent that publishes the record to the channel. */
export async function runJob({ buyer = 'buyer', wants, title, params, maxPriceUsdc, carrier, buyerKey = 'requester.key', verifierKey = 'verifier.key', log = console.log, extraBids = [] }) {
  const rec = { at: new Date().toISOString(), messages: [] };
  const note = async (m) => { rec.messages.push({ ...m, envelope: await publish(carrier, m) }); };
  const job = newJob({ buyer, wants, title, params, maxPriceUsdc });
  await note(job);
  log(`JOB ${title} (max ${maxPriceUsdc} USDC) ${job.jobId.slice(0, 10)}`);
  const market = await sellers();
  const fit = market.filter((s) => s.verified && s.service && s.price && s.worker && s.keyFile && new RegExp(wants, 'i').test(s.service));
  const bids = [...(await Promise.all(fit.map((s) => bid(job, s)))), ...extraBids];
  for (const b of bids) { await note(b); log(`BID ${b.seller} ${b.priceE6 / 1e6} USDC`); }
  const { winner, table } = await judge(job, bids, market);
  rec.table = table;
  if (!winner) { await note({ type: 'no-award', jobId: job.jobId, table }); log('no bid passes'); return rec; }
  const w = market.find((s) => s.name === winner.seller);
  // the award funds ScorePayEscrow for the winner; the release pays it score% of this and refunds the rest
  const p = await fundJob({ buyerKey, agentId: w.agentId, amount: String(winner.priceE6 / 1e6), task: `exchange:${job.jobId}`, verifier: keyAccount(verifierKey).address });
  await note({ type: 'award', jobId: job.jobId, seller: w.name, agentId: w.agentId, escrowId: p.escrowId, payTx: p.tx, table });
  log(`AWARD ${w.name} escrow ${p.escrowId} fund ${p.tx}`);
  // the winner works only once the escrow names it and is funded (settleByScore re-reads it before serving)
  const s = await settleByScore({ escrowId: p.escrowId, seller: w, job: { title, params }, verifierKey, log });
  await note({ type: 'delivery', jobId: job.jobId, seller: w.name, delivery: s.delivery });
  await note({ type: 'settled', jobId: job.jobId, seller: w.name, score: s.verdict.score, reasons: s.verdict.reasons, paid: s.paid, refunded: s.refunded, releaseTx: s.releaseTx, feedbackRecorded: s.feedbackRecorded });
  await note({ type: 'proof', jobId: job.jobId, seller: w.name, releaseTx: s.releaseTx, resultHash: s.resultHash, result: s.result });
  log(`SETTLED ${w.name} ${s.verdict.score}/100 release ${s.releaseTx}`);
  Object.assign(rec, { jobId: job.jobId, title, seller: w.name, agentId: w.agentId, priceE6: winner.priceE6, payTx: p.tx, escrowId: p.escrowId, score: s.verdict.score, paid: s.paid, refunded: s.refunded, releaseTx: s.releaseTx, resultHash: s.resultHash, result: s.result });
  fs.appendFileSync(EXCHANGE_LOG, `${JSON.stringify(rec, big)}\n`);
  return rec;
}
