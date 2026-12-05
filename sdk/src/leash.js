// The agent's side of LEASH: resolve a name, quote, pay under the cap, file a request over it, and read spending and
// pending requests. Every payment re-reads the payee's five checks on chain first and refuses before signing if one
// fails. The agent never holds a funded key: it signs a Bloxchain meta-transaction for LeashPolicy.pay or .request,
// and the broadcaster submits it from the agent's BasicAccount (the account's guard allows the agent nothing else).
import fs from 'node:fs';
import path from 'node:path';
import { getAddress, keccak256, parseAbi, parseEventLogs, parseUnits, stringToHex } from 'viem';
import { BLOX_DIR, REPO, SEPOLIA, chain, keyAccount, publicClient as pub, readJson, DEPLOYMENTS } from './config.js';
import { preferredToken } from './ens.js';
import { deployments, fleetState, reputationOf, resolveAgent } from './fleet.js';

const d = () => readJson(DEPLOYMENTS);
const quoterAbi = parseAbi([
  'function quoteExactOutputSingle((address tokenIn, address tokenOut, uint256 amount, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountIn, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)',
]);
export const escrowAbi = parseAbi([
  'function tasks(bytes32) view returns (address requester, address token, uint256 amount, uint256 agentId, address verifier, uint64 deadline, uint8 status)',
  'function release(bytes32 escrowId, bytes32 resultHash, uint8 score, bytes signature)',
  'function payeeOf(uint256 agentId) view returns (address)',
  // copied from ProofPayEscrow.sol: payee is indexed, so a signature without it decodes no live Released log
  'event Released(bytes32 indexed escrowId, uint256 indexed agentId, address indexed payee, uint256 amount, bytes32 resultHash, uint8 score)',
  'event FeedbackRecorded(bytes32 indexed escrowId, uint256 indexed agentId, bool ok)',
]);
const erc20 = parseAbi(['function balanceOf(address) view returns (uint256)', 'function decimals() view returns (uint8)', 'function symbol() view returns (string)']);
export const ESCROW_STATUS = ['None', 'Funded', 'Released', 'Refunded'];
export const REQUEST_STATUS = ['NONE', 'PENDING', 'APPROVED', 'CANCELLED', 'EXPIRED'];

/** The five payer checks for `name`, read from chain now and anchored to the fleet's parent and LeashPolicy. */
export { resolveAgent };

/** A fleet entry by name or label: the payer's account and the key file its agent signs with. */
export function fleetAgent(nameOrLabel) {
  const { agents = {}, parent } = fleetState();
  const a = agents[nameOrLabel] || agents[`${nameOrLabel}.${parent?.name}`]
    || Object.values(agents).find((x) => x.name === nameOrLabel);
  if (!a?.account) throw new Error(`${nameOrLabel} is not a spawned fleet agent`);
  return a;
}

/** Uniswap QuoterV2: the tokenIn needed for exactly `amountOut` of tokenOut. Same token: no swap. */
export async function quote({ tokenIn, tokenOut, amountOut, fee = d().swap?.fee ?? 500 }) {
  if (getAddress(tokenIn) === getAddress(tokenOut)) return { amountIn: BigInt(amountOut), swap: false, fee: 0 };
  const { result } = await pub.simulateContract({
    address: getAddress(d().external.QuoterV2), abi: quoterAbi, functionName: 'quoteExactOutputSingle',
    args: [{ tokenIn: getAddress(tokenIn), tokenOut: getAddress(tokenOut), amount: BigInt(amountOut), fee, sqrtPriceLimitX96: 0n }],
  });
  return { amountIn: result[0], swap: true, fee };
}

export const taskIdOf = (text) => keccak256(stringToHex(text));

/**
 * Everything a payment needs, with no key touched: the payee re-verified, its ENSIP-31 token, a Uniswap quote with
 * slippage, and the payer's remaining cap. `refused` is set (and nothing may be signed) when a check fails.
 * Give `amountOut` in tokenOut's base units, or `amount` as a decimal string in the payee's token: the payee is
 * resolved once and that one resolution picks the token, its units and the agentId paid.
 */
export async function preparePayment({ from, to, amountOut, amount, task, verifier, slippageBps = 100, ttlSec = 86_400, client }) {
  const payer = fleetAgent(from);
  const payee = await resolveAgent(to, client ? { client } : undefined);
  if (!payee.verified) return { refused: `refusing to pay ${payee.name}: ${payee.problems.join('; ')}`, payee };
  const { policy, policyAbi } = deployments();
  const tokenIn = getAddress(payer.token);
  const tokenOut = preferredToken(payee.paymentPreference, chain.id) || tokenIn;
  const [decimals, symbol] = await Promise.all([
    pub.readContract({ address: tokenOut, abi: erc20, functionName: 'decimals' }),
    pub.readContract({ address: tokenOut, abi: erc20, functionName: 'symbol' }).catch(() => '?'),
  ]);
  if (amountOut === undefined) amountOut = parseUnits(String(amount), decimals);
  const q = await quote({ tokenIn, tokenOut, amountOut });
  const maxIn = q.swap ? (q.amountIn * BigInt(10_000 + slippageBps)) / 10_000n : q.amountIn;
  const remaining = await pub.readContract({ address: policy, abi: policyAbi, functionName: 'remainingToday', args: [payer.account, tokenIn] });
  const balance = await pub.readContract({ address: tokenIn, abi: erc20, functionName: 'balanceOf', args: [payer.account] });
  const p = {
    taskId: taskIdOf(task || `${payer.name}->${payee.name}:${Date.now()}`),
    agentId: BigInt(payee.agentId),
    verifier: getAddress(verifier || (await ownerOf(payer.account))),
    deadline: BigInt(Math.floor(Date.now() / 1000) + ttlSec),
    tokenIn, maxIn, tokenOut, amountOut: BigInt(amountOut), poolFee: q.swap ? q.fee : 0,
  };
  return {
    payer, payee: { name: payee.name, agentId: payee.agentId, payee: payee.payee, checks: payee.checks }, p, quote: q,
    out: { address: tokenOut, decimals, symbol }, remaining, balance, underCap: maxIn <= remaining,
  };
}

/** The account's owner, read from chain: the policy allows only verifiers the owner named, and setup names the owner. */
export async function ownerOf(account) {
  return getAddress(await pub.readContract({ address: getAddress(account), abi: parseAbi(['function owner() view returns (address)']), functionName: 'owner' }));
}

/** blox/ (L1) supplies the governed-call plumbing; the agent's call rides the same one-signature path as the owner's. */
async function blox() {
  const dir = BLOX_DIR;
  if (!fs.existsSync(path.join(dir, 'common.mjs'))) throw new Error('blox/common.mjs is not on disk (L1)');
  const common = await import(path.join(dir, 'common.mjs'));
  const sdk = await import('@bloxchain/sdk');
  return { common, sdk };
}

/** The agent key signs LeashPolicy.pay or .request as a meta-transaction; the broadcaster submits it. */
async function asAgent(payer, fnKey, args) {
  const { common, sdk } = await blox();
  const { FN, governedCall, publicClient, chain: c, walletFor, accountFromKeyFile, POLICY, policyAbi } = common;
  const { keyFile } = await import(path.join(BLOX_DIR, 'keys.mjs'));
  const agent = keyAccount(payer.agentKeyFile);
  const broadcaster = accountFromKeyFile(keyFile('broadcaster'));
  const account = getAddress(payer.account);
  const guard = new sdk.GuardController(publicClient, walletFor(broadcaster), account, c);
  const fn = FN[fnKey];
  const { encodeFunctionData } = await import('viem');
  const data = encodeFunctionData({ abi: policyAbi, functionName: fnKey, args });
  return governedCall({
    account, signer: agent, broadcaster,
    handlerSelector: sdk.GUARD_CONTROLLER_FUNCTION_SELECTORS.REQUEST_AND_APPROVE_EXECUTION_SELECTOR,
    operationType: fn.opType, target: POLICY, executionSelector: fn.selector, executionParams: `0x${data.slice(10)}`,
    submit: (signed, opts) => guard.requestAndApproveExecution(signed, opts),
  });
}

const asStruct = (p) => ({ taskId: p.taskId, agentId: p.agentId, verifier: p.verifier, deadline: p.deadline, tokenIn: p.tokenIn, maxIn: p.maxIn, tokenOut: p.tokenOut, amountOut: p.amountOut, poolFee: p.poolFee });

function policyEvents(receipt) {
  const { policyAbi } = deployments();
  return parseEventLogs({ abi: policyAbi, logs: receipt.logs });
}

/** Pays `to` exactly `amountOut` of its preferred token, under `from`'s daily cap. Over the cap it refuses: file a request. */
export async function pay(args) {
  const prep = await preparePayment(args);
  if (prep.refused) return { status: 'refused', reason: prep.refused, payee: prep.payee };
  if (!prep.underCap) {
    return { status: 'over-cap', reason: `needs up to ${prep.p.maxIn} of ${prep.p.tokenIn}, ${prep.remaining} left today: file a request`, ...prep };
  }
  if (prep.balance < prep.p.maxIn) return { status: 'refused', reason: `the account holds ${prep.balance}, needs ${prep.p.maxIn}`, ...prep };
  const r = await asAgent(prep.payer, 'pay', [asStruct(prep.p)]);
  const paid = policyEvents(r.receipt).find((e) => e.eventName === 'Paid');
  return { status: 'paid', tx: r.hash, escrowId: paid?.args.escrowId, spentIn: paid?.args.spentIn, ...prep };
}

/** Files an over-cap payment as PENDING for the owner's one tap; `ttlSec` bounds how long it waits. */
export async function request({ ttlSec = 3_600, ...args }) {
  const prep = await preparePayment(args);
  if (prep.refused) return { status: 'refused', reason: prep.refused, payee: prep.payee };
  const r = await asAgent(prep.payer, 'request', [asStruct(prep.p), BigInt(ttlSec)]);
  const ev = policyEvents(r.receipt).find((e) => e.eventName === 'Requested');
  return { status: 'pending', tx: r.hash, id: ev?.args.id, expiresAt: ev?.args.expiresAt, ...prep };
}

/** Today's cap, spend and remainder for an agent, plus its account balance and ERC-8004 reputation. */
export async function spending(nameOrLabel) {
  const a = fleetAgent(nameOrLabel);
  const { policy, policyAbi } = deployments();
  const rd = (functionName, args) => pub.readContract({ address: policy, abi: policyAbi, functionName, args });
  const token = getAddress(a.token);
  const [cap, spent, remaining, balance] = await Promise.all([
    rd('dailyCap', [a.account, token]), rd('spentToday', [a.account, token]), rd('remainingToday', [a.account, token]),
    pub.readContract({ address: token, abi: erc20, functionName: 'balanceOf', args: [a.account] }),
  ]);
  return { name: a.name, account: a.account, agentId: a.agentId, token, cap, spent, remaining, balance, reputation: await reputationOf(a.agentId).catch(() => null) };
}

/**
 * Every request the agent's account filed, newest first: its status, expiry and the whole payment it would make
 * (payee agentId, verifier, escrow deadline, tokens and amounts), so the owner sees what one tap approves.
 */
export async function pending(nameOrLabel, { all = false } = {}) {
  const a = fleetAgent(nameOrLabel);
  const { policy, policyAbi } = deployments();
  const ids = await pub.readContract({ address: policy, abi: policyAbi, functionName: 'requestIdsOf', args: [a.account] });
  const out = [];
  for (const id of [...ids].reverse()) {
    // requestOf reads EXPIRED itself (block.timestamp > expiresAt, the same test approve reverts on): use its status,
    // not a local clock.
    const [p, status, expiresAt] = await pub.readContract({ address: policy, abi: policyAbi, functionName: 'requestOf', args: [id] });
    const s = REQUEST_STATUS[status];
    if (all || s === 'PENDING') {
      out.push({
        id, status: s, expiresAt, taskId: p.taskId, agentId: p.agentId, verifier: p.verifier, deadline: p.deadline,
        tokenIn: p.tokenIn, maxIn: p.maxIn, tokenOut: p.tokenOut, amountOut: p.amountOut, poolFee: p.poolFee,
      });
    }
  }
  return { name: a.name, account: a.account, requests: out };
}

/**
 * The verifier's release: it signs Release(escrowId, resultHash, score) and relays it; the escrow pays and writes
 * reputation. The verifier is the paying account's owner (the policy refuses any other), so the owner key signs.
 */
export async function release({ escrowId, result = 'ok', score = 100, verifierKey = 'blox-owner.key', relayKey = verifierKey }) {
  const verifier = keyAccount(verifierKey);
  const named = (await escrowOf(escrowId)).verifier;
  if (getAddress(named) !== verifier.address) throw new Error(`escrow ${escrowId} names verifier ${named}, not ${verifierKey} (${verifier.address})`);
  const resultHash = keccak256(stringToHex(result));
  const signature = await verifier.signTypedData({
    domain: { name: 'ProofPay', version: '1', chainId: chain.id, verifyingContract: SEPOLIA.escrow },
    types: { Release: [{ name: 'escrowId', type: 'bytes32' }, { name: 'resultHash', type: 'bytes32' }, { name: 'score', type: 'uint8' }] },
    primaryType: 'Release',
    message: { escrowId, resultHash, score },
  });
  const { walletFor } = await import('./config.js');
  const relay = walletFor(keyAccount(relayKey));
  const hash = await relay.writeContract({ address: SEPOLIA.escrow, abi: escrowAbi, functionName: 'release', args: [escrowId, resultHash, score, signature], gas: 3_000_000n });
  const rc = await pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
  if (rc.status !== 'success') throw new Error(`release reverted ${hash}`);
  const ev = parseEventLogs({ abi: escrowAbi, logs: rc.logs });
  return { tx: hash, released: ev.find((e) => e.eventName === 'Released')?.args, feedbackRecorded: ev.find((e) => e.eventName === 'FeedbackRecorded')?.args.ok ?? false };
}

export async function escrowOf(escrowId) {
  const t = await pub.readContract({ address: SEPOLIA.escrow, abi: escrowAbi, functionName: 'tasks', args: [escrowId] });
  return { escrowId, requester: t[0], token: t[1], amount: t[2], agentId: t[3], verifier: t[4], deadline: t[5], status: ESCROW_STATUS[t[6]] };
}

