// The owner's side of the leash, with the OWNER key (the agent key cannot reach any of it):
//   node scripts/owner.mjs pending              the account's requests
//   node scripts/owner.mjs approve <id>         approve a PENDING request: the swap and escrow run now, logged "approved"
//   node scripts/owner.mjs cancel <id> [why]    cancel it, logged "cancelled"
//   node scripts/owner.mjs topup <hbar>         send the agent key HBAR for its gas
// Each owner call goes through LeashAccount.exec, so the request sits on the account the agent's limits are kept for.
import { encodeFunctionData, parseEther, formatEther } from 'viem';
import { publicClient as pub, walletFor, evmAccount, abiOf, txLink, WHBAR, TOKENS } from '../src/config.js';
import { leash, pending } from '../src/leash.js';
import { logDecision, closeClients } from '../src/hcs.js';

const [cmd, arg, ...rest] = process.argv.slice(2);
const L = leash();
const owner = walletFor('operator');
const big = (_k, v) => (typeof v === 'bigint' ? v.toString() : v);
const out = (v) => console.log(JSON.stringify(v, big, 2));

async function asOwner(functionName, args) {
  const inner = encodeFunctionData({ abi: abiOf('LeashPolicy'), functionName, args });
  const data = encodeFunctionData({ abi: abiOf('LeashAccount'), functionName: 'exec', args: [L.policy, 0n, inner] });
  const gas = await pub.estimateGas({ account: owner.account, to: L.account, data });
  const hash = await owner.sendTransaction({ to: L.account, data, gas: (gas * 105n) / 100n }); // Hedera bills >= 80% of the limit
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
  if (r.status !== 'success') throw new Error(`${functionName} reverted: ${txLink(hash)}`);
  return { hash, gasUsed: r.gasUsed, gasLimit: (gas * 105n) / 100n };
}
const spent = () => pub.readContract({ address: L.policy, abi: abiOf('LeashPolicy'), functionName: 'spentToday', args: [L.account, WHBAR] });

if (cmd === 'pending') out(await pending());
else if (cmd === 'approve' || cmd === 'cancel') {
  const id = BigInt(arg);
  const req = (await pending()).find((r) => r.id === id);
  if (!req) throw new Error(`no request ${id}`);
  if (req.status !== 'PENDING') throw new Error(`request ${id} is ${req.status}`);
  const s0 = await spent();
  const t = await asOwner(cmd, [id]);
  const now = (await pending()).find((r) => r.id === id);
  const rec = { by: 'owner', action: cmd, decision: cmd === 'approve' ? 'approved' : 'cancelled', requestId: id, account: L.account,
    taskId: req.taskId, amountOut: req.amountOut, maxIn: req.maxIn, status: now.status, tx: t.hash };
  if (cmd === 'approve') {
    const p = await pub.readContract({ address: L.policy, abi: abiOf('LeashPolicy'), functionName: 'requestOf', args: [id] });
    rec.escrowId = await pub.readContract({ address: L.policy, abi: abiOf('LeashPolicy'), functionName: 'escrowIdFor', args: [L.account, p[0].taskId] });
    rec.spent = `${Number(await spent() - s0) / 10 ** TOKENS[WHBAR].decimals} WHBAR`;
  } else if (rest.length) rec.reason = rest.join(' ');
  const hcs = await logDecision(L.topicId, 'operator', rec);
  out({ ...rec, txLink: txLink(t.hash), gasUsed: t.gasUsed, gasLimit: t.gasLimit, hcs });
} else if (cmd === 'topup') {
  const to = evmAccount('agent').address;
  const hash = await owner.sendTransaction({ to, value: parseEther(arg) });
  await pub.waitForTransactionReceipt({ hash });
  out({ topup: arg, agent: to, tx: txLink(hash), agentHbar: formatEther(await pub.getBalance({ address: to })) });
} else {
  console.error('usage: owner.mjs pending | approve <id> | cancel <id> [why] | topup <hbar>'); process.exitCode = 2;
}
closeClients();
