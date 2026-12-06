// Paid by the score: a buyer hires a seller it has never met through ScorePayEscrow. The buyer funds the job, the
// seller delivers, the buyer's own check scores the delivery against the chain, and the release pays the seller
// score% of the escrow and refunds the rest to the buyer in the same transaction. The score lands on the seller's
// ERC-8004 reputation, so the next buyer sees it before it hires.
import fs from 'node:fs';
import path from 'node:path';
import { getAddress, keccak256, parseAbi, parseEventLogs, parseUnits, formatUnits, stringToHex } from 'viem';
import { REPO, SEPOLIA, chain, keyAccount, publicClient as pub, readJson, walletFor, DEPLOYMENTS } from './config.js';
import { reputationOf } from './fleet.js';
import { sellers, workerFor, checkerFor } from './market.js';

export const SCOREPAY_LOG = path.join(REPO, 'deployments', 'sepolia-scorepay.jsonl');
export const scorePay = () => getAddress(readJson(DEPLOYMENTS).contracts.ScorePayEscrow.address);
const USDC = getAddress('0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238');
const big = (_k, v) => (typeof v === 'bigint' ? v.toString() : v);

export const scorePayAbi = parseAbi([
  'function fund(bytes32 taskId, address token, uint256 amount, uint256 agentId, address verifier, uint64 deadline) returns (bytes32)',
  'function release(bytes32 escrowId, bytes32 resultHash, uint8 score, bytes signature)',
  'function escrowIdOf(address requester, bytes32 taskId) pure returns (bytes32)',
  'function tasks(bytes32) view returns (address requester, address token, uint256 amount, uint256 agentId, address verifier, uint64 deadline, uint8 status)',
  'event Funded(bytes32 indexed escrowId, address indexed requester, uint256 indexed agentId, bytes32 taskId, address token, uint256 amount, address verifier, uint64 deadline)',
  'event Released(bytes32 indexed escrowId, uint256 indexed agentId, address indexed payee, uint256 paid, uint256 refunded, bytes32 resultHash, uint8 score)',
  'event FeedbackRecorded(bytes32 indexed escrowId, uint256 indexed agentId, bool ok)',
]);
const erc20 = parseAbi(['function approve(address, uint256) returns (bool)', 'function allowance(address, address) view returns (uint256)', 'function balanceOf(address) view returns (uint256)']);

async function sent(hash, what) {
  const rc = await pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
  if (rc.status !== 'success') throw new Error(`${what} reverted ${hash}`);
  return rc;
}

/** The buyer locks `amount` USDC for the seller's agent, releasable only by `verifier`'s signed score. */
export async function fundJob({ buyerKey, agentId, amount, task, verifier, ttlSec = 3_600 }) {
  const buyer = keyAccount(buyerKey);
  const w = walletFor(buyer);
  const value = parseUnits(String(amount), 6);
  const esc = scorePay();
  if ((await pub.readContract({ address: USDC, abi: erc20, functionName: 'allowance', args: [buyer.address, esc] })) < value) {
    await sent(await w.writeContract({ address: USDC, abi: erc20, functionName: 'approve', args: [esc, value * 1000n] }), 'approve');
  }
  const taskId = keccak256(stringToHex(task));
  const deadline = BigInt(Math.floor(Date.now() / 1000) + ttlSec);
  const hash = await w.writeContract({ address: esc, abi: scorePayAbi, functionName: 'fund', args: [taskId, USDC, value, BigInt(agentId), getAddress(verifier), deadline] });
  const rc = await sent(hash, 'fund');
  const ev = parseEventLogs({ abi: scorePayAbi, logs: rc.logs }).find((e) => e.eventName === 'Funded');
  return { tx: hash, escrowId: ev.args.escrowId, amount: value };
}

/** The verifier signs Release(escrowId, resultHash, score); the split happens on chain. */
export async function releaseByScore({ escrowId, result, score, verifierKey, relayKey = verifierKey }) {
  const verifier = keyAccount(verifierKey);
  const resultHash = keccak256(stringToHex(result));
  const signature = await verifier.signTypedData({
    domain: { name: 'ScorePay', version: '1', chainId: chain.id, verifyingContract: scorePay() },
    types: { Release: [{ name: 'escrowId', type: 'bytes32' }, { name: 'resultHash', type: 'bytes32' }, { name: 'score', type: 'uint8' }] },
    primaryType: 'Release',
    message: { escrowId, resultHash, score },
  });
  const hash = await walletFor(keyAccount(relayKey)).writeContract({ address: scorePay(), abi: scorePayAbi, functionName: 'release', args: [escrowId, resultHash, score, signature], gas: 3_000_000n });
  const rc = await sent(hash, 'release');
  const ev = parseEventLogs({ abi: scorePayAbi, logs: rc.logs });
  const r = ev.find((e) => e.eventName === 'Released').args;
  return { tx: hash, resultHash, paid: r.paid, refunded: r.refunded, payee: r.payee, feedbackRecorded: ev.find((e) => e.eventName === 'FeedbackRecorded')?.args.ok ?? false };
}

const STATUS = ['None', 'Funded', 'Released', 'Refunded'];
/** A ScorePayEscrow job as the contract holds it. */
export async function scoreEscrowOf(escrowId) {
  const t = await pub.readContract({ address: scorePay(), abi: scorePayAbi, functionName: 'tasks', args: [escrowId] });
  return { escrowId, requester: t[0], token: t[1], amount: t[2], agentId: t[3], verifier: t[4], deadline: t[5], status: STATUS[t[6]] };
}

/**
 * The seller serves a funded ScorePayEscrow job, the buyer's check scores it at the current block, and the verifier
 * releases: score% to the seller, the rest back to the buyer. The hashed result names the block the check ran at.
 */
export async function settleByScore({ escrowId, seller, job, verifierKey = 'verifier.key', log = console.log }) {
  const e = await scoreEscrowOf(escrowId);
  if (e.status !== 'Funded' || String(e.agentId) !== String(seller.agentId)) throw new Error(`escrow ${escrowId} is ${e.status} for agent ${e.agentId}`);
  const w = await workerFor(seller.label);
  const check = await checkerFor(seller.label);
  let delivery = null;
  let error = null;
  try { delivery = w ? await w.serve(job.params, { agentKeyFile: seller.keyFile }) : null; } catch (err) { error = err.shortMessage || err.message; }
  const atBlock = await pub.getBlockNumber();
  const verdict = w && check ? await check({ ...job, atBlock }, delivery, { seller: seller.name }) : { score: 0, reasons: [`${seller.name} runs no worker: nothing delivered`] };
  if (error) verdict.reasons.unshift(`worker failed: ${error}`);
  log(`check ${seller.name}: ${verdict.score}/100 ${verdict.reasons.join('; ') || 'matches the pool'}`);
  const result = JSON.stringify({ job: { ...job, atBlock }, delivery, verdict }, big);
  const r = await releaseByScore({ escrowId, result, score: verdict.score, verifierKey });
  return { delivery, verdict, result, resultHash: r.resultHash, releaseTx: r.tx, paid: formatUnits(r.paid, 6), refunded: formatUnits(r.refunded, 6), feedbackRecorded: r.feedbackRecorded };
}

/**
 * hire(job, checker, maxPrice): pick the seller (by label, or the best reputation then price among those offering
 * `wants`), refuse one priced over maxPrice, fund, take the delivery, score it with the service's own check, release.
 */
export async function hireByScore({ seller: label, wants, job, maxPrice, buyerKey = 'requester.key', verifierKey = 'verifier.key', log = console.log }) {
  const list = (await sellers()).filter((s) => s.verified && s.price && s.agentId);
  const fit = label ? list.filter((s) => s.label === label) : list.filter((s) => new RegExp(wants, 'i').test(s.service || ''));
  fit.sort((a, b) => (b.jobs ? b.reputation : 50) - (a.jobs ? a.reputation : 50) || a.priceValue - b.priceValue);
  const pick = fit[0];
  if (!pick) throw new Error(`no verified seller ${label || `offering "${wants}"`}`);
  if (maxPrice != null && pick.priceValue > maxPrice) throw new Error(`${pick.name} asks ${pick.price}, over the max ${maxPrice}`);
  const amount = pick.price.split(' ')[0];
  const task = `${keyAccount(buyerKey).address}->${pick.name}: ${job.title} @${Date.now()}`;
  log(`hire ${pick.name} (agent ${pick.agentId}, ${pick.price}, ${pick.jobs ? `${pick.reputation}/100 over ${pick.jobs} jobs` : 'unrated'})`);
  const f = await fundJob({ buyerKey, agentId: pick.agentId, amount, task, verifier: keyAccount(verifierKey).address });
  log(`funded ${amount} USDC, escrow ${f.escrowId}, tx ${f.tx}`);
  const w = await workerFor(pick.label);
  const check = await checkerFor(pick.label);
  let delivery = null;
  let error = null;
  try { delivery = w ? await w.serve(job.params, { agentKeyFile: pick.keyFile }) : null; } catch (err) { error = err.shortMessage || err.message; }
  const atBlock = await pub.getBlockNumber();
  const verdict = w && check ? await check({ ...job, atBlock }, delivery, { seller: pick.name }) : { score: 0, reasons: [`${pick.name} runs no worker: nothing delivered`] };
  if (error) verdict.reasons.unshift(`worker failed: ${error}`);
  log(`score ${verdict.score}/100 ${verdict.reasons.join('; ') || 'matches the chain'}`);
  const result = JSON.stringify({ job: { ...job, atBlock }, delivery, verdict }, big);
  const r = await releaseByScore({ escrowId: f.escrowId, result, score: verdict.score, verifierKey });
  log(`released: ${formatUnits(r.paid, 6)} USDC to ${pick.name}, ${formatUnits(r.refunded, 6)} USDC back to the buyer, tx ${r.tx}`);
  const rep = await reputationOf(pick.agentId);
  const rec = {
    at: new Date().toISOString(), escrow: scorePay(), buyer: keyAccount(buyerKey).address, seller: pick.name, agentId: pick.agentId,
    price: pick.price, job, fundTx: f.tx, escrowId: f.escrowId, score: verdict.score, reasons: verdict.reasons,
    paid: formatUnits(r.paid, 6), refunded: formatUnits(r.refunded, 6), payee: r.payee, resultHash: r.resultHash, result,
    releaseTx: r.tx, feedbackRecorded: r.feedbackRecorded, reputationAfter: { jobs: Number(rep.count), average: rep.average },
  };
  fs.appendFileSync(SCOREPAY_LOG, `${JSON.stringify(rec, big)}\n`);
  return rec;
}
