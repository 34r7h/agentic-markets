// SELF-TEST on Ethereum Sepolia, among the maintainers' own keys (never counted as activity):
//   a requester pays scout.proofpay-agents.eth by name through ProofPay, a separate verifier releases it, and the
//   agent's ERC-8004 reputation gains a ProofPay feedback entry. A name that does not verify is refused first.
//
//   node scripts/ens-selftest.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseAbi } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { ProofPay, NETWORKS, taskIdFor, resultHashOf } from '../src/index.js';

const DIR = path.join(os.homedir(), '.config/proofpay-ethglobal');
const STATE = path.join(DIR, 'ens-state.json');
const state = JSON.parse(fs.readFileSync(STATE, 'utf8'));
const save = () => fs.writeFileSync(STATE, JSON.stringify(state, null, 2), { mode: 0o600 });
const key = (f) => privateKeyToAccount(fs.readFileSync(path.join(DIR, f), 'utf8').trim());
const RPC = process.env.SEPOLIA_RPC || NETWORKS.sepolia.rpcUrl;
const name = process.argv[2] || `scout.${state.name}`;

const requester = new ProofPay({ network: 'sepolia', escrow: state.escrow, rpcUrl: RPC, account: key('requester.key') });
const verifier = new ProofPay({ network: 'sepolia', escrow: state.escrow, rpcUrl: RPC, account: key('verifier.key') });
const usdc = NETWORKS.sepolia.tokens.MockUSDC.address;
const erc20 = parseAbi(['function mint(address,uint256)', 'function balanceOf(address) view returns (uint256)']);
const bal = (a) => requester.public.readContract({ address: usdc, abi: erc20, functionName: 'balanceOf', args: [a] });

// 1. A name that does not name an agent is refused before any money moves.
try {
  await requester.fundByName({ name: `spike.${state.name}`, taskId: taskIdFor('selftest:refuse'), amount: 1n, verifier: verifier.account.address, deadline: 0n });
  throw new Error('fundByName paid an unverified name');
} catch (e) {
  if (/paid an unverified/.test(e.message)) throw e;
  console.log('refused unverified name:', e.message.slice(0, 140));
}

// 2. Pay the verified name: 2 MockUSDC, token chosen from its ENSIP-31 payment-preference.
const amount = 2_000_000n;
if ((await bal(requester.account.address)) < amount) {
  const r = await requester._write(usdc, erc20, 'mint', [requester.account.address, amount * 5n]);
  console.log('mint (test token)', r.transactionHash);
}
const run = (state.selftests ||= []);
const ref = `selftest:ens:${name}:${Date.now()}`;
const taskId = taskIdFor(ref);
const deadline = BigInt(Math.floor(Date.now() / 1000) + 7 * 86400);
const before = await bal((await requester.resolveAgent(name)).payee);
const f = await requester.fundByName({ name, taskId, amount, verifier: verifier.account.address, deadline });
console.log('fundByName', name, 'agentId', String(f.agent.agentId), f.hash);

// 3. A separate verifier signs and relays the release; the payee and reputation are read back.
const resultHash = resultHashOf({ task: ref, result: 'self-test deliverable' });
const signature = await verifier.signRelease({ taskId, requester: requester.account.address, resultHash, score: 90 });
const rel = await verifier.release({ taskId, requester: requester.account.address, resultHash, score: 90, signature });
const after = await bal(f.agent.payee);
const rep = await requester.reputation(f.agent.agentId);
console.log('release', rel.hash, 'feedbackRecorded', rel.feedbackRecorded, 'payee +', String(after - before), 'reputation', JSON.stringify(rep, (k, v) => (typeof v === 'bigint' ? String(v) : v)));
run.push({ label: 'SELF-TEST', name, agentId: String(f.agent.agentId), ref, fund_tx: f.hash, release_tx: rel.hash, paid: String(after - before), feedbackRecorded: rel.feedbackRecorded });
save();
if (after - before !== amount || !rel.feedbackRecorded) process.exitCode = 1;
