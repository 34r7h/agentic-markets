// The leash on Hedera: the agent's pay and request go through its LeashAccount to the one LeashPolicy, which swaps
// WHBAR to SAUCE on SaucerSwap V2 and escrows it in ProofPayEscrow. Every decision, the chain's or the agent's own,
// is written to the HCS topic in deployments/hedera.json before the call returns.
import { parseAbi, keccak256, toHex, formatUnits, parseUnits, BaseError, ContractFunctionRevertedError, decodeErrorResult } from 'viem';
import {
  publicClient as pub, walletFor, evmAccount, readDeployments, abiOf, txLink, QUOTER, WHBAR, SAUCE, POOL_FEE, TOKENS,
} from './config.js';
import { logDecision } from './hcs.js';

const quoterAbi = parseAbi(['function quoteExactOutputSingle((address tokenIn,address tokenOut,uint256 amount,uint24 fee,uint160 sqrtPriceLimitX96)) returns (uint256 amountIn,uint160,uint32,uint256)']);
const erc20 = parseAbi(['function balanceOf(address) view returns (uint256)']);
const SLIPPAGE_BPS = 500n; // maxIn = quote + 5%
const fmt = (v, t) => `${formatUnits(BigInt(v), TOKENS[t].decimals)} ${TOKENS[t].symbol}`;

export function leash() {
  const d = readDeployments();
  if (!d.contracts?.LeashAccount) throw new Error('no LeashAccount in deployments/hedera.json; run scripts/deploy.mjs');
  return {
    account: d.contracts.LeashAccount.address, policy: d.contracts.LeashPolicy.address, escrow: d.contracts.ProofPayEscrow.address,
    topicId: d.hcs?.topicId, payeeAgentId: BigInt(d.payee?.agentId ?? 0), verifier: d.owner?.evm,
  };
}
const policyAbi = () => abiOf('LeashPolicy');
const accountAbi = () => abiOf('LeashAccount');

/** WHBAR needed now for `amountOut` SAUCE through the WHBAR/SAUCE 0.30% pool (SaucerSwap V2 QuoterV2, live). */
export async function quote(amountOut) {
  const { result } = await pub.simulateContract({ address: QUOTER, abi: quoterAbi, functionName: 'quoteExactOutputSingle',
    args: [{ tokenIn: WHBAR, tokenOut: SAUCE, amount: amountOut, fee: POOL_FEE, sqrtPriceLimitX96: 0n }] });
  const amountIn = result[0];
  return { amountIn, maxIn: amountIn + (amountIn * SLIPPAGE_BPS) / 10_000n };
}

export async function spending() {
  const L = leash();
  const read = (functionName, args) => pub.readContract({ address: L.policy, abi: policyAbi(), functionName, args });
  const [cap, spent, remaining, balance] = await Promise.all([
    read('dailyCap', [L.account, WHBAR]), read('spentToday', [L.account, WHBAR]), read('remainingToday', [L.account, WHBAR]),
    pub.readContract({ address: WHBAR, abi: erc20, functionName: 'balanceOf', args: [L.account] }),
  ]);
  const oneSauce = await quote(1_000_000n);
  return { account: L.account, token: 'WHBAR', cap, spent, remaining, balance, sauceInWhbar: oneSauce.amountIn,
    human: { cap: fmt(cap, WHBAR), spentToday: fmt(spent, WHBAR), remainingToday: fmt(remaining, WHBAR), balance: fmt(balance, WHBAR), oneSauceCosts: fmt(oneSauce.amountIn, WHBAR) } };
}

export function payment(L, task, amountOut, maxIn) {
  return { taskId: keccak256(toHex(`leash-hedera:${task}:${Date.now()}`)), agentId: L.payeeAgentId, verifier: L.verifier,
    deadline: BigInt(Math.floor(Date.now() / 1000) + 3 * 86_400), tokenIn: WHBAR, maxIn, tokenOut: SAUCE, amountOut, poolFee: POOL_FEE };
}
const brief = (p) => ({ taskId: p.taskId, payeeAgentId: p.agentId, amountOut: fmt(p.amountOut, SAUCE), maxIn: fmt(p.maxIn, WHBAR) });

export function revertName(e) {
  const r = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null;
  if (r?.data?.errorName) return `${r.data.errorName}(${(r.data.args || []).join(', ')})`;
  const data = e?.walk?.()?.data || e?.data || e?.cause?.data || (e?.message || '').match(/0x[0-9a-f]{8,}/i)?.[0];
  if (data) { try { const x = decodeErrorResult({ abi: [...policyAbi(), ...accountAbi()], data }); return `${x.errorName}(${(x.args || []).join(', ')})`; } catch {} }
  return (e.shortMessage || e.message || String(e)).split('\n')[0].slice(0, 200);
}

async function send(functionName, args, gasFloor) {
  const L = leash();
  const w = walletFor('agent');
  const gas = await pub.estimateGas({ account: w.account, to: L.account,
    data: (await import('viem')).encodeFunctionData({ abi: accountAbi(), functionName, args }) });
  const hash = await w.writeContract({ address: L.account, abi: accountAbi(), functionName, args, gas: (gas * 105n) / 100n > gasFloor ? (gas * 105n) / 100n : gasFloor });
  const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 90_000 });
  if (receipt.status !== 'success') throw Object.assign(new Error(`${functionName} reverted on chain`), { hash });
  return { hash, receipt };
}

/** The agent pays `sauce` SAUCE for `task`. Within today's cap it is ALLOWED and escrowed; over it the chain refuses. */
export async function pay({ sauce, task, onchainRefusal = true }) {
  const L = leash();
  const amountOut = parseUnits(String(sauce), 6);
  const q = await quote(amountOut);
  const p = payment(L, task, amountOut, q.maxIn);
  const before = await spending();
  const base = { by: 'agent', action: 'pay', task, account: L.account, ...brief(p), quotedIn: fmt(q.amountIn, WHBAR), remainingBefore: before.human.remainingToday };
  try {
    const { hash, receipt } = await send('pay', [p], 0n);
    const escrowId = await pub.readContract({ address: L.policy, abi: policyAbi(), functionName: 'escrowIdFor', args: [L.account, p.taskId] });
    const after = await spending();
    const rec = { ...base, decision: 'allowed', tx: hash, escrowId, spent: fmt(after.spent - before.spent, WHBAR), gasUsed: receipt.gasUsed };
    const log = await logDecision(L.topicId, 'agent', rec);
    return { ...rec, txLink: txLink(hash), hcs: log };
  } catch (e) {
    const reason = revertName(e);
    if (!/CapExceeded/.test(reason)) throw e;
    let tx = null;
    if (onchainRefusal) {
      // The refusal is a transaction too: sent past the failed estimate with a tight gas limit, so HashScan shows it.
      const w = walletFor('agent');
      tx = await w.writeContract({ address: L.account, abi: accountAbi(), functionName: 'pay', args: [p], gas: 120_000n });
      await pub.waitForTransactionReceipt({ hash: tx, timeout: 90_000 }).catch(() => null);
    }
    const after = await spending();
    const rec = { ...base, decision: 'refused', reason, tx, spentTodayAfter: after.human.spentToday };
    const log = await logDecision(L.topicId, 'agent', rec);
    return { ...rec, txLink: tx && txLink(tx), hcs: log, next: 'over the cap: file it with hedera_request for the owner' };
  }
}

/** The agent files an over-cap payment for the owner: PENDING, nothing moves. */
export async function request({ sauce, task, ttlMinutes = 60 }) {
  const L = leash();
  const amountOut = parseUnits(String(sauce), 6);
  const q = await quote(amountOut);
  const p = payment(L, task, amountOut, q.maxIn);
  const { hash } = await send('request', [p, BigInt(Math.round(ttlMinutes * 60))], 0n);
  const ids = await pub.readContract({ address: L.policy, abi: policyAbi(), functionName: 'requestIdsOf', args: [L.account] });
  const id = ids[ids.length - 1];
  const rec = { by: 'agent', action: 'request', decision: 'pending', task, account: L.account, requestId: id, ...brief(p), quotedIn: fmt(q.amountIn, WHBAR), tx: hash };
  const log = await logDecision(L.topicId, 'agent', rec);
  return { ...rec, txLink: txLink(hash), hcs: log };
}

/** The agent decides not to spend at all, and says why. */
export async function decline({ task, reason }) {
  const L = leash();
  const rec = { by: 'agent', action: 'decline', decision: 'declined', task, account: L.account, reason };
  return { ...rec, hcs: await logDecision(L.topicId, 'agent', rec) };
}

const STATUS = ['NONE', 'PENDING', 'APPROVED', 'CANCELLED', 'EXPIRED'];
export async function pending() {
  const L = leash();
  const ids = await pub.readContract({ address: L.policy, abi: policyAbi(), functionName: 'requestIdsOf', args: [L.account] });
  return Promise.all(ids.map(async (id) => {
    const [p, status, expiresAt] = await pub.readContract({ address: L.policy, abi: policyAbi(), functionName: 'requestOf', args: [id] });
    return { id, status: STATUS[status], expiresAt: new Date(Number(expiresAt) * 1000).toISOString(), ...brief(p) };
  }));
}

export const agentAddress = () => evmAccount('agent').address;
