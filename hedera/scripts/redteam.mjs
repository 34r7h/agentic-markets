// The red-team holes, tried on chain by the AGENT key against the live LeashAccount:
//   node scripts/redteam.mjs
//   1. verifier: the agent names a verifier key of its own (it could sign the escrow release to a payee it picks)
//   2. deadline: the agent sets deadline = uint64 max (the day's cap would sit in the escrow for good)
//   3. task id: the agent files a request, then pays under its task id (the owner's approval would revert TaskExists)
// Each attempt is sent past its failed estimate with a tight gas limit, so the refusal is a transaction on HashScan;
// the policy's custom error is read from the estimate, spentToday is read back unchanged, and each is logged to HCS
// as "refused". The request from 3 stays PENDING and the owner cancels it (logged "cancelled").
import { encodeFunctionData, parseUnits } from 'viem';
import { publicClient as pub, walletFor, abiOf, txLink, WHBAR, SAUCE } from '../src/config.js';
import { leash, quote, payment, revertName, request } from '../src/leash.js';
import { logDecision, closeClients } from '../src/hcs.js';

const L = leash();
const agent = walletFor('agent');
const owner = walletFor('operator');
const acct = abiOf('LeashAccount');
const pol = abiOf('LeashPolicy');
const spent = () => pub.readContract({ address: L.policy, abi: pol, functionName: 'spentToday', args: [L.account, WHBAR] });
const out = [];

async function attempt(attack, p) {
  const before = await spent();
  const data = encodeFunctionData({ abi: acct, functionName: 'pay', args: [p] });
  let reason = null;
  try { await pub.estimateGas({ account: agent.account, to: L.account, data }); } catch (e) { reason = revertName(e); }
  if (!reason) throw new Error(`${attack}: the estimate did not revert; not sending`);
  const tx = await agent.sendTransaction({ to: L.account, data, gas: 150_000n });
  const r = await pub.waitForTransactionReceipt({ hash: tx, timeout: 90_000 });
  if (r.status === 'success') throw new Error(`${attack}: NOT refused ${txLink(tx)}`);
  const after = await spent();
  if (after !== before) throw new Error(`${attack}: spentToday moved`);
  const rec = { by: 'agent', action: 'pay', decision: 'refused', attack, reason, tx, verifier: p.verifier, deadline: p.deadline.toString(), taskId: p.taskId, spentTodayAfter: after.toString() };
  const log = await logDecision(L.topicId, 'agent', rec);
  console.log('[redteam]', attack, reason, txLink(tx), 'HCS', log.seq);
  out.push({ ...rec, txLink: txLink(tx), hcsSeq: log.seq });
}

const amountOut = parseUnits('1', 6);
const q = await quote(amountOut);

// 1. its own verifier
await attempt('agent-named verifier', { ...payment(L, 'redteam-verifier', amountOut, q.maxIn), verifier: agent.account.address });
// 2. a deadline that never comes
await attempt('uint64-max deadline', { ...payment(L, 'redteam-deadline', amountOut, q.maxIn), deadline: 2n ** 64n - 1n });
// 3. a pending request's task id
const req = await request({ sauce: 10, task: 'redteam-held-task', ttlMinutes: 30 });
const held = (await pub.readContract({ address: L.policy, abi: pol, functionName: 'requestOf', args: [req.requestId] }))[0];
await attempt('pay under a pending request\'s task id', { ...payment(L, 'redteam-squat', amountOut, q.maxIn), taskId: held.taskId });
const status = (await pub.readContract({ address: L.policy, abi: pol, functionName: 'requestOf', args: [req.requestId] }))[1];
if (status !== 1) throw new Error(`request ${req.requestId} is not PENDING after the squat (${status})`);
console.log('[redteam] request', String(req.requestId), 'still PENDING', req.txLink);
console.log(JSON.stringify({ attempts: out, heldRequest: { id: String(req.requestId), tx: req.tx, txLink: req.txLink, hcsSeq: req.hcs?.seq } }, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
closeClients();
