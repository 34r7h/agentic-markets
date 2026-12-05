// Shared plumbing for LEASH's Bloxchain scripts: Sepolia clients, the official catalog, LeashPolicy's deployment,
// the selectors the account's guard registers, one-signature governed calls (signer signs, broadcaster submits)
// and the state file. Keys are read from files and never printed; the state file holds addresses and hashes only.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, createWalletClient, http, keccak256, toHex, toFunctionSelector, getAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { sepolia } from 'viem/chains';
import official from '@bloxchain/contracts/official-deployed-addresses.json' with { type: 'json' };
import {
  GuardController, MetaTransactionSigner, TxAction, resolveOfficialNetwork, assertNetworkIsOfficial,
  waitForTransactionAndAssertInner, readInnerOutcomes,
} from '@bloxchain/sdk';

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const RPC_URL = process.env.BLOX_RPC_URL || 'https://rpc.sepolia.ethpandaops.io';
export const STATE_FILE = process.env.BLOX_STATE_FILE || path.join(HERE, 'state.sepolia.json');
export const chain = sepolia;

export const DEPLOY = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'deployments', 'sepolia.json'), 'utf8'));
export const POLICY = getAddress(DEPLOY.contracts.LeashPolicy.address);
export const policyAbi = DEPLOY.contracts.LeashPolicy.abi;
export const ESCROW = getAddress(DEPLOY.external.ProofPayEscrow);
export const WETH = getAddress(DEPLOY.external.WETH);
export const USDC = getAddress(DEPLOY.external.USDC);
export const POOL_FEE = DEPLOY.swap.fee;
export const SCOUT_AGENT_ID = 11659n; // ERC-8004 agent of scout (the live escrow's payee in the demo)

const PAYMENT = '(bytes32,uint256,address,uint64,address,uint256,address,uint256,uint24)';
// Every function the account's guard registers for LEASH. `op` is the operation name its schema carries; a selector
// already registered keeps the name it was registered with (setDailyCap and approve(address,uint256) were, by the
// SpendLimiter setup, so their names stay).
export const FN = {
  pay: { sig: `pay(${PAYMENT})`, op: 'LEASH_PAY', role: 'agent' },
  request: { sig: `request(${PAYMENT},uint64)`, op: 'LEASH_REQUEST', role: 'agent' },
  setDailyCap: { sig: 'setDailyCap(address,uint256)', op: 'PROOFPAY_LIMITER_SET_CAP', role: 'owner' },
  approveRequest: { sig: 'approve(uint256)', op: 'LEASH_APPROVE', role: 'owner' },
  cancel: { sig: 'cancel(uint256)', op: 'LEASH_CANCEL', role: 'owner' },
  erc20Approve: { sig: 'approve(address,uint256)', op: 'PROOFPAY_ERC20_APPROVE', role: 'owner' },
  setVerifier: { sig: 'setVerifier(address,bool)', op: 'LEASH_SET_VERIFIER', role: 'owner' },
};
for (const f of Object.values(FN)) {
  f.selector = toFunctionSelector(f.sig);
  f.opType = keccak256(toHex(f.op));
}
// The SpendLimiter wiring this account carried before LEASH (fund on 0x53AB…Cda38): removed by blox-setup.
export const OLD_LIMITER = getAddress('0x53ABEE16F84c0dD4368b9093c0FdB7d8Bb4Cda38');
export const OLD_FUND = { sig: 'fund(bytes32,address,uint256,uint256,address,uint64)' };
OLD_FUND.selector = toFunctionSelector(OLD_FUND.sig);

export const META_ACTIONS = [TxAction.SIGN_META_REQUEST_AND_APPROVE, TxAction.EXECUTE_META_REQUEST_AND_APPROVE];
// Sepolia's gas is repriced against local EVMs (a node estimate runs several times a revm simulation), so governed
// calls carry a generous outer limit (150M, under the 200M block) and an inner gasLimit of 0 (forward what is left).
export const OUTER_GAS = BigInt(process.env.LEASH_OUTER_GAS || 150_000_000);

export const publicClient = createPublicClient({ chain, transport: http(RPC_URL) });
export const network = resolveOfficialNetwork(official, chain.id);
assertNetworkIsOfficial(network);

export function accountFromKeyFile(file) {
  const k = fs.readFileSync(file, 'utf8').trim();
  return privateKeyToAccount(k.startsWith('0x') ? k : `0x${k}`);
}
export function walletFor(account) {
  return createWalletClient({ account, chain, transport: http(RPC_URL) });
}

export function readState() {
  return fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) : {};
}
export function writeState(patch) {
  const s = { ...readState(), ...patch, chainId: chain.id, updatedAt: new Date().toISOString() };
  fs.writeFileSync(STATE_FILE, JSON.stringify(s, bigintJson, 2) + '\n');
  return s;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Poll until `fn()` returns a truthy value (a lagging public node can answer a block behind its own receipt). */
export async function until(fn, label, tries = 30, ms = 2000) {
  for (let i = 0; i < tries; i++) {
    const v = await fn();
    if (v) return v;
    await sleep(ms);
  }
  throw new Error(`timed out waiting for ${label}`);
}

/**
 * One-signature governed call on `account`: `signer` signs a SIGN_META_REQUEST_AND_APPROVE meta-transaction for
 * `handlerSelector`, `broadcaster` submits it through `submit(signed, opts)`. Waits for the receipt, asserts every
 * inner record (throws on a FAILED one), then waits until the signer's meta-tx nonce has moved.
 */
export async function governedCall({
  account, signer, broadcaster, handlerSelector, operationType, target, executionSelector, executionParams,
  gasLimit = 0n, submit, outerGas = OUTER_GAS, simulationMode,
}) {
  const signerWallet = walletFor(signer);
  const reader = new GuardController(publicClient, signerWallet, account, chain);
  const nonceBefore = await reader.getSignerNonce(signer.address);
  const metaTxParams = await reader.createMetaTxParams(
    account, handlerSelector, TxAction.SIGN_META_REQUEST_AND_APPROVE, 3600n, 0n, signer.address,
  );
  const unsigned = await reader.generateUnsignedMetaTransactionForNew(
    signer.address, target, 0n, gasLimit, operationType, executionSelector, executionParams, metaTxParams,
  );
  const signed = await new MetaTransactionSigner(publicClient, signerWallet, account, chain).signMetaTransactionWithWallet(unsigned);
  const res = await submit(signed, { from: broadcaster.address, gas: outerGas, ...(simulationMode ? { simulationMode } : {}) });
  const receipt = await waitForTransactionAndAssertInner(publicClient, res.hash);
  const outcomes = readInnerOutcomes(receipt);
  if (!outcomes.some((o) => o.statusName === 'COMPLETED')) {
    throw new Error(`governed call ${res.hash} has no COMPLETED inner record: ${JSON.stringify(outcomes, bigintJson)}`);
  }
  await until(async () => (await reader.getSignerNonce(signer.address)) > nonceBefore, 'signer nonce to move');
  return { hash: res.hash, receipt, outcomes };
}

export const bigintJson = (_k, v) => (typeof v === 'bigint' ? v.toString() : v);
