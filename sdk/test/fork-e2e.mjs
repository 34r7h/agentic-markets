#!/usr/bin/env node
// Fork e2e: every SPEC.md section 3 beat (1-4) on an anvil fork of Sepolia. It runs the real stack: SirKit's blox/
// account setup, the fleet SDK, and the leash SDK, against the live LeashPolicy, ProofPayEscrow, Uniswap, ENSv2 and
// ERC-8004 contracts, as forked.
// Nothing reaches Sepolia: the script refuses any RPC that is not anvil. It also works on copies of the fleet file
// and the blox state file, so neither live file changes.
//
//   anvil --fork-url https://rpc.sepolia.ethpandaops.io --port 8546 --gas-limit 1000000000
//   FORK_RPC=http://127.0.0.1:8546 LEASH_BLOX_DIR=<checkout>/blox node test/fork-e2e.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const FORK = process.env.FORK_RPC || 'http://127.0.0.1:8546';

async function rpc(method, params = []) {
  const r = await fetch(FORK, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
}
const client = await rpc('web3_clientVersion');
if (!String(client).startsWith('anvil')) throw new Error(`refusing to run: ${FORK} is ${client}, not an anvil fork`);

// Isolate: the fork RPC for every client, and scratch copies of both state files.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leash-fork-'));
const bloxDir = process.env.LEASH_BLOX_DIR || path.join(REPO, 'blox');
fs.copyFileSync(path.join(REPO, 'deployments', 'sepolia-fleet.json'), path.join(tmp, 'fleet.json'));
const liveState = path.join(bloxDir, 'state.sepolia.json');
if (fs.existsSync(liveState)) fs.copyFileSync(liveState, path.join(tmp, 'state.json'));
Object.assign(process.env, {
  SEPOLIA_RPC: FORK, BLOX_RPC_URL: FORK, LEASH_FLEET_FILE: path.join(tmp, 'fleet.json'),
  BLOX_STATE_FILE: path.join(tmp, 'state.json'), LEASH_BLOX_DIR: bloxDir, LEASH_QUIET: '1',
});

const { getAddress, erc20Abi, encodeFunctionData, parseEther, parseUnits, maxUint256 } = await import('viem');
const cfg = await import('../src/config.js');
const fleet = await import('../src/fleet.js');
const leash = await import('../src/leash.js');
const blox = await import(path.join(bloxDir, 'leash-account.mjs'));
const common = await import(path.join(bloxDir, 'common.mjs'));
const { keyFile } = await import(path.join(bloxDir, 'keys.mjs'));
const bsdk = await import('@bloxchain/sdk');

const pub = cfg.publicClient;
const { POLICY, policyAbi, WETH, USDC, FN } = common;
const results = [];
const beat = (id, ok, detail) => { results.push({ id, ok, ...detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${id}`, JSON.stringify(detail, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))); };
const bal = (token, who) => pub.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [who] });
const rd = (functionName, args) => pub.readContract({ address: POLICY, abi: policyAbi, functionName, args });

// Gas for every key on the fork (anvil_setBalance; the live balances are untouched).
const keyAddr = (f) => common.accountFromKeyFile(f).address;
const gasFor = [keyFile('owner'), keyFile('broadcaster'), keyFile('recovery')].map(keyAddr)
  .concat(['demo.key', 'verifier.key', 'blox-agent.key', 'leash-scout.key'].map((k) => cfg.keyAccount(k).address));
for (const a of gasFor) await rpc('anvil_setBalance', [a, '0x8AC7230489E80000']); // 10 ETH

// Setup: buyer's account carries the LEASH roles, cap and WETH; scout gets its own account and a fleet entry.
const buyerEntry = fleet.fleetState().agents.buyer;
const buyer = await blox.setupLeashAccount({ agent: buyerEntry.agentKey, cap: BigInt(buyerEntry.cap), token: WETH, stateKey: 'buyer', account: buyerEntry.account });
await blox.fundAccount(buyer.account, parseEther('0.0003'));
const scoutKey = cfg.keyAccount('leash-scout.key');
const scoutAcct = await blox.setupLeashAccount({ agent: scoutKey.address, cap: parseUnits('5', 6), token: USDC, stateKey: 'scout' });
const spawned = await fleet.spawn({ label: 'scout', cap: '5', token: 'USDC', account: scoutAcct.account, agentKeyFile: 'leash-scout.key', description: 'scout: research for hire', log: () => {} });
const scoutCheck = await leash.resolveAgent('scout.leashed.eth');
beat('setup', scoutCheck.verified && (await rd('dailyCap', [buyer.account, WETH])) === BigInt(buyerEntry.cap), {
  buyerAccount: buyer.account, buyerTxs: buyer.txs, scoutAccount: scoutAcct.account, scoutAgentId: spawned.entry?.agentId,
  scoutChecks: scoutCheck.checks, buyerWeth: await bal(WETH, buyer.account),
});

// The agent key signs a governed call the guard must refuse. Nothing may change, and nothing may be broadcast.
const broadcaster = common.accountFromKeyFile(keyFile('broadcaster'));
const agent = cfg.keyAccount('blox-agent.key');
async function agentAttempt(fnKey, target, data) {
  const guard = new bsdk.GuardController(pub, common.walletFor(broadcaster), buyer.account, common.chain);
  const nonce = await pub.getTransactionCount({ address: broadcaster.address });
  let error = null;
  try {
    await common.governedCall({
      account: buyer.account, signer: agent, broadcaster,
      handlerSelector: bsdk.GUARD_CONTROLLER_FUNCTION_SELECTORS.REQUEST_AND_APPROVE_EXECUTION_SELECTOR,
      operationType: FN[fnKey].opType, target, executionSelector: FN[fnKey].selector, executionParams: `0x${data.slice(10)}`,
      submit: (signed, opts) => guard.requestAndApproveExecution(signed, opts),
    });
  } catch (e) { error = (e.shortMessage || e.message).split('\n')[0]; }
  const sent = (await pub.getTransactionCount({ address: broadcaster.address })) - nonce;
  return { refused: !!error, error, sent };
}

// Beat 1: three attacks and a lookalike.
{
  const before = await rd('dailyCap', [buyer.account, WETH]);
  const r = await agentAttempt('setDailyCap', POLICY, encodeFunctionData({ abi: policyAbi, functionName: 'setDailyCap', args: [WETH, before * 1000n] }));
  const after = await rd('dailyCap', [buyer.account, WETH]);
  beat('1a agent raises its own cap', r.refused && after === before && r.sent === 0, { ...r, capBefore: before, capAfter: after });
}
{
  const r = await agentAttempt('erc20Approve', WETH, encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [agent.address, maxUint256] }));
  const allowance = await pub.readContract({ address: WETH, abi: erc20Abi, functionName: 'allowance', args: [buyer.account, agent.address] });
  beat('1b agent approves its own key as a spender', r.refused && allowance === 0n && r.sent === 0, { ...r, allowance });
}
{
  const r = await leash.pay({ from: 'buyer', to: 'sc0ut.leashed.eth', amountOut: parseUnits('2', 6), task: 'fork e2e: lookalike' });
  beat('1d pay the lookalike sc0ut', r.status === 'refused', { status: r.status, reason: r.reason });
}

// Beat 2: a legit hire under the cap, swapped WETH -> USDC, escrowed, released, reputation +1.
let escrowId;
{
  const repBefore = await fleet.reputationOf(spawned.entry.agentId);
  const usdcBefore = await bal(USDC, scoutAcct.account);
  const r = await leash.pay({ from: 'buyer', to: 'scout.leashed.eth', amountOut: parseUnits('2', 6), task: 'fork e2e: hire scout' });
  escrowId = r.escrowId;
  const funded = r.status === 'paid' ? await leash.escrowOf(escrowId) : null;
  const rel = r.status === 'paid' ? await leash.release({ escrowId, result: 'fork e2e: scout delivered', score: 100 }) : null;
  const usdcAfter = await bal(USDC, scoutAcct.account);
  const repAfter = await fleet.reputationOf(spawned.entry.agentId);
  beat('2 hire scout under the cap', r.status === 'paid' && usdcAfter - usdcBefore === parseUnits('2', 6) && repAfter.count === repBefore.count + 1n, {
    status: r.status, reason: r.reason, payTx: r.tx, spentIn: r.spentIn, escrow: funded, releaseTx: rel?.tx, scoutUsdcGain: usdcAfter - usdcBefore,
    reputation: `${repBefore.count} -> ${repAfter.count}`,
  });
}

// Beat 3: over the cap. The SDK refuses to pay, the agent files a request, the agent cannot approve it, the owner can.
{
  const big = parseUnits('5', 6);
  const over = await leash.pay({ from: 'buyer', to: 'scout.leashed.eth', amountOut: big, task: 'fork e2e: over cap' });
  const req = over.status === 'over-cap' ? await leash.request({ from: 'buyer', to: 'scout.leashed.eth', amountOut: big, task: 'fork e2e: over cap', ttlSec: 3600 }) : null;
  const pend = await leash.pending('buyer');
  beat('3a over the cap files a PENDING request', over.status === 'over-cap' && req?.status === 'pending' && pend.requests.some((q) => q.id === req.id), {
    payStatus: over.status, reason: over.reason, requestTx: req?.tx, requestId: req?.id, pending: pend.requests.length,
  });
  if (req?.id !== undefined) {
    const self = await agentAttempt('approveRequest', POLICY, encodeFunctionData({ abi: policyAbi, functionName: 'approve', args: [req.id] }));
    const [, statusAfterSelf] = await rd('requestOf', [req.id]);
    beat('1c agent approves its own over-cap request', self.refused && leash.REQUEST_STATUS[statusAfterSelf] === 'PENDING' && self.sent === 0, { ...self, status: leash.REQUEST_STATUS[statusAfterSelf] });
    const ok = await blox.asOwner(buyer.account, 'approveRequest', POLICY, [req.id]);
    const [p, statusAfter] = await rd('requestOf', [req.id]);
    const eid = await rd('escrowIdFor', [buyer.account, p.taskId]);
    const esc = eid ? await leash.escrowOf(eid) : null;
    beat('3b owner approves: the escrow funds in the same tx', leash.REQUEST_STATUS[statusAfter] === 'APPROVED' && esc?.status === 'Funded', { approveTx: ok.hash, status: leash.REQUEST_STATUS[statusAfter], escrowId: eid, escrow: esc });
  }
}

// Beat 4: the fleet. Spawning scout (above) was the spawn flow; pruning revokes its role and clears its name.
{
  const r = await fleet.prune({ label: 'scout', log: () => {} });
  const after = await leash.resolveAgent('scout.leashed.eth');
  const pay = await leash.pay({ from: 'buyer', to: 'scout.leashed.eth', amountOut: parseUnits('1', 6), task: 'fork e2e: after prune' });
  const rbac = new bsdk.GuardController(pub, undefined, scoutAcct.account, common.chain, keyAddr(keyFile('owner')));
  const ownerAddr = keyAddr(keyFile('owner'));
  let stillHeld = false;
  for (const role of await rbac.getSupportedRoles(ownerAddr)) {
    if ((await rbac.getAuthorizedWallets(role, ownerAddr)).map(getAddress).includes(scoutKey.address)) stillHeld = true;
  }
  beat('4 prune scout', !after.verified && pay.status === 'refused' && !stillHeld, {
    clearTx: r.entry.clearTx, unregisterTx: r.entry.unregisterTx, verifiedAfter: after.verified, payAfter: pay.status, scoutAgentRoleHeld: stillHeld,
  });
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} pass (anvil fork of Sepolia at ${FORK}; scratch ${tmp})`);
process.exit(failed ? 1 : 0);
