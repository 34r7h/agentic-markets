// LEASH governed accounts on Sepolia: one Bloxchain BasicAccount per agent, its guard pointed at LeashPolicy and its
// roles split per SPEC 4.1. The owner, broadcaster and recovery keys are ~/.config/proofpay-ethglobal/blox-*.key
// (read from file, never printed); the agent is an address whose key only ever signs meta-transactions (the
// broadcaster pays the gas).
//
//   setupLeashAccount({ agent, cap, token = WETH, stateKey, account? })  -> { account, agentRole, txs }
//     `account` adopts an existing BasicAccount owned by blox-owner instead of minting; any other non-system role
//     holding `agent` is removed and stale whitelist targets on the six selectors are dropped.
//     idempotent: reads chain first and skips what is in place; the account for `stateKey` is remembered in the
//     state file (BLOX_STATE_FILE, default blox/state.sepolia.json), so a rerun never mints a second one.
//       1. mint a BasicAccount (official catalog factory), 1-day time lock
//       2. guard batch: register pay, request, setDailyCap, approve(uint256), cancel -> LeashPolicy and
//          ERC20 approve -> token, all one-signature (SIGN/EXECUTE_META_REQUEST_AND_APPROVE)
//       3. role batch: a fresh agent role holding `agent`, granted pay + request (and the requestAndApproveExecution
//          gate they ride on) and nothing else; the owner role setDailyCap, approve, cancel and ERC20 approve; the
//          broadcaster submits all six
//       4. owner-signed governed calls: setDailyCap(token, cap) and token.approve(LeashPolicy, max)
//   revokeAgent(account, agent) -> { removedRole, tx }   removes the agent's role (its wallet and every grant with it)
//   fundAccount(account, amountWei)                       the owner EOA wraps ETH and sends WETH to the account
import { encodeFunctionData, erc20Abi, maxUint256, getAddress, parseAbi, keccak256, toHex } from 'viem';
import {
  BasicFactory, getOfficialBasicMint, basicFactorySendGasLimit, assertOwnedAccount, getOfficialAddress,
  GuardController, RuntimeRBAC, TxAction, EngineBlox,
  GUARD_CONTROLLER_FUNCTION_SELECTORS as GCS, GUARD_CONTROLLER_OPERATION_TYPES,
  RUNTIME_RBAC_FUNCTION_SELECTORS as RBS, RUNTIME_RBAC_OPERATION_TYPES,
  GuardConfigActionType, encodeRegisterFunction, encodeAddTargetToWhitelist, encodeRemoveTargetFromWhitelist,
  guardConfigBatchExecutionParams,
  RoleConfigActionType, encodeCreateRole, encodeAddWallet, encodeAddFunctionToRole, encodeRemoveRole,
  roleConfigBatchExecutionParams, createBitmapFromActions, getBitValue,
} from '@bloxchain/sdk';
import { keyFile } from './keys.mjs';
import {
  chain, publicClient, network, POLICY, policyAbi, WETH, FN, META_ACTIONS, accountFromKeyFile, walletFor,
  readState, writeState, governedCall, until,
} from './common.mjs';

const lc = (s) => s.toLowerCase();
// Glamsterdam Sepolia reprices state creation: a mint simulates at ~16M in revm but needs >100M on the node (the
// catalog's 100M overlay now reverts OperationFailed); 150M fits the 200M block. Override with LEASH_MINT_GAS.
const MINT_GAS = BigInt(process.env.LEASH_MINT_GAS || 150_000_000);
const SYSTEM_ROLES = new Set([EngineBlox.OWNER_ROLE, EngineBlox.BROADCASTER_ROLE, EngineBlox.RECOVERY_ROLE].map(lc));
const keys = () => ({
  owner: accountFromKeyFile(keyFile('owner')),
  broadcaster: accountFromKeyFile(keyFile('broadcaster')),
  recovery: accountFromKeyFile(keyFile('recovery')),
});
const log = (...a) => { if (!process.env.LEASH_QUIET) console.log('[leash-account]', ...a); };

function remember(stateKey, patch) {
  const s = readState();
  const accounts = { ...(s.accounts || {}) };
  accounts[stateKey] = { ...(accounts[stateKey] || {}), ...patch };
  writeState({ accounts });
  return accounts[stateKey];
}

function ctx(account, k) {
  return {
    guard: new GuardController(publicClient, walletFor(k.broadcaster), account, chain),
    rbac: new RuntimeRBAC(publicClient, walletFor(k.broadcaster), account, chain),
    R: new GuardController(publicClient, undefined, account, chain, k.owner.address),
    guardDefs: getOfficialAddress(network, 'GuardControllerDefinitions'),
    rbacDefs: getOfficialAddress(network, 'RuntimeRBACDefinitions'),
  };
}

function roleBatch(account, k, c, acts) {
  return governedCall({
    account, signer: k.owner, broadcaster: k.broadcaster,
    handlerSelector: RBS.ROLE_CONFIG_BATCH_META_SELECTOR,
    operationType: RUNTIME_RBAC_OPERATION_TYPES.ROLE_CONFIG_BATCH,
    target: account, executionSelector: RBS.ROLE_CONFIG_BATCH_EXECUTE_SELECTOR,
    executionParams: roleConfigBatchExecutionParams(publicClient, c.rbacDefs, acts),
    submit: (signed, opts) => c.rbac.roleConfigBatchRequestAndApprove(signed, opts),
  });
}

/** An owner-signed one-signature call from the account (setDailyCap, approve, cancel, ERC20 approve). */
export function asOwner(account, fnKey, target, args, abi = policyAbi) {
  const k = keys();
  const c = ctx(getAddress(account), k);
  const fn = FN[fnKey];
  const name = fn.sig.slice(0, fn.sig.indexOf('('));
  const data = encodeFunctionData({ abi, functionName: name, args });
  return governedCall({
    account: getAddress(account), signer: k.owner, broadcaster: k.broadcaster,
    handlerSelector: GCS.REQUEST_AND_APPROVE_EXECUTION_SELECTOR,
    operationType: fn.opType, target: getAddress(target), executionSelector: fn.selector, executionParams: `0x${data.slice(10)}`,
    submit: (signed, opts) => c.guard.requestAndApproveExecution(signed, opts),
  });
}

export async function setupLeashAccount({ agent, cap, token = WETH, stateKey, account: adopt }) {
  if (!agent || cap === undefined || !stateKey) throw new Error('setupLeashAccount needs { agent, cap, stateKey }');
  agent = getAddress(agent); token = getAddress(token); cap = BigInt(cap);
  const k = keys();
  const txs = {};
  let rec = (readState().accounts || {})[stateKey] || {};

  // 1. mint (or adopt). The mint hash is remembered before the wait, so a crash mid-wait recovers the account.
  if (!rec.account && adopt) rec = remember(stateKey, { account: getAddress(adopt), adopted: true, agent, token, policy: POLICY });
  if (!rec.account) {
    const { factory: factoryAddress } = getOfficialBasicMint(network);
    const factory = new BasicFactory(publicClient, walletFor(k.owner), factoryAddress, chain, basicFactorySendGasLimit(network));
    let hash = rec.mintTx;
    if (!hash) {
      ({ hash } = await factory.cloneBlox(
        { initialOwner: k.owner.address, broadcaster: k.broadcaster.address, recovery: k.recovery.address, timeLockPeriodSec: 86_400n },
        { from: k.owner.address, gas: MINT_GAS },
      ));
      rec = remember(stateKey, { mintTx: hash });
    }
    const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 600_000 });
    if (receipt.status !== 'success') { remember(stateKey, { mintTx: undefined }); throw new Error(`mint ${hash} reverted`); }
    const minted = factory.cloneAddressFromReceipt(receipt);
    if (!minted) throw new Error(`no account address in mint receipt ${hash}`);
    txs.mint = hash;
    rec = remember(stateKey, { account: getAddress(minted), mintTx: hash, agent, token, policy: POLICY });
    log(stateKey, 'minted', rec.account, hash);
  }
  const account = getAddress(rec.account);
  await until(async () => { try { await assertOwnedAccount(publicClient, account, k.owner.address); return true; } catch { return false; } }, 'account owned by owner');
  const c = ctx(account, k);

  // 2. guard
  const supported = new Set((await c.R.getSupportedFunctions(k.owner.address)).map((s) => lc(s.slice(0, 10))));
  // Only asked of a supported function, so a failed read is an RPC failure: rethrow it, or the batch re-adds a listed target and reverts.
  const targetsOf = async (sel) => (await c.R.getFunctionWhitelistTargets(sel, k.owner.address)).map(getAddress);
  const gActs = [];
  for (const [key, fn] of Object.entries(FN)) {
    const target = key === 'erc20Approve' ? token : POLICY;
    if (!supported.has(lc(fn.selector))) {
      gActs.push({ actionType: GuardConfigActionType.REGISTER_FUNCTION, data: encodeRegisterFunction(publicClient, c.guardDefs, fn.sig, fn.op, META_ACTIONS) });
    }
    const current = supported.has(lc(fn.selector)) ? await targetsOf(fn.selector) : [];
    for (const stale of current.filter((t) => t !== target)) {
      gActs.push({ actionType: GuardConfigActionType.REMOVE_TARGET_FROM_WHITELIST, data: encodeRemoveTargetFromWhitelist(publicClient, c.guardDefs, fn.selector, stale) });
    }
    if (!current.includes(target)) {
      gActs.push({ actionType: GuardConfigActionType.ADD_TARGET_TO_WHITELIST, data: encodeAddTargetToWhitelist(publicClient, c.guardDefs, fn.selector, target) });
    }
  }
  if (gActs.length) {
    const r = await governedCall({
      account, signer: k.owner, broadcaster: k.broadcaster,
      handlerSelector: GCS.GUARD_CONFIG_BATCH_META_SELECTOR,
      operationType: GUARD_CONTROLLER_OPERATION_TYPES.CONTROLLER_CONFIG_BATCH,
      target: account, executionSelector: GCS.GUARD_CONFIG_BATCH_EXECUTE_SELECTOR,
      executionParams: guardConfigBatchExecutionParams(publicClient, c.guardDefs, gActs),
      submit: (signed, opts) => c.guard.guardConfigBatchRequestAndApprove(signed, opts),
    });
    txs.guardBatch = r.hash;
    remember(stateKey, { guardBatchTx: r.hash });
    log(stateKey, 'guard batch', gActs.length, 'actions', r.hash);
  }

  // 3. roles. Grants on the execution gate are irrevocable per role, so each agent gets its own role; revokeAgent
  //    removes the role and the gate goes with it.
  if (!rec.agentRoleName) rec = remember(stateKey, { agentRoleName: `LEASH_AGENT_${Date.now().toString(36).toUpperCase()}` });
  const agentRole = keccak256(toHex(rec.agentRoleName));
  const roles = new Set((await c.R.getSupportedRoles(k.owner.address)).map(lc));
  const permsOf = async (role) => roles.has(lc(role))
    ? new Set((await c.R.getActiveRolePermissions(role, k.owner.address)).map((p) => lc(p.functionSelector)))
    : new Set();
  const bit = (a) => getBitValue(createBitmapFromActions([a]));
  const grant = (role, selector, action) => ({
    actionType: RoleConfigActionType.ADD_FUNCTION_TO_ROLE,
    data: encodeAddFunctionToRole(publicClient, c.rbacDefs, role, { functionSelector: selector, grantedActionsBitmap: bit(action), handlerForSelectors: [selector] }),
  });
  const rActs = [];
  for (const role of roles) {
    if (SYSTEM_ROLES.has(role) || role === lc(agentRole)) continue;
    const w = (await c.R.getAuthorizedWallets(role, k.owner.address)).map(getAddress);
    if (w.includes(agent)) rActs.push({ actionType: RoleConfigActionType.REMOVE_ROLE, data: encodeRemoveRole(publicClient, c.rbacDefs, role) });
  }
  if (!roles.has(lc(agentRole))) rActs.push({ actionType: RoleConfigActionType.CREATE_ROLE, data: encodeCreateRole(publicClient, c.rbacDefs, rec.agentRoleName, 1n) });
  const wallets = roles.has(lc(agentRole)) ? (await c.R.getAuthorizedWallets(agentRole, k.owner.address)).map(getAddress) : [];
  if (!wallets.includes(agent)) rActs.push({ actionType: RoleConfigActionType.ADD_WALLET, data: encodeAddWallet(publicClient, c.rbacDefs, agentRole, agent) });
  const have = { agent: await permsOf(agentRole), owner: await permsOf(EngineBlox.OWNER_ROLE), broadcaster: await permsOf(EngineBlox.BROADCASTER_ROLE) };
  const roleHash = { agent: agentRole, owner: EngineBlox.OWNER_ROLE };
  for (const fn of Object.values(FN)) {
    if (!have[fn.role].has(lc(fn.selector))) rActs.push(grant(roleHash[fn.role], fn.selector, TxAction.SIGN_META_REQUEST_AND_APPROVE));
    if (!have.broadcaster.has(lc(fn.selector))) rActs.push(grant(EngineBlox.BROADCASTER_ROLE, fn.selector, TxAction.EXECUTE_META_REQUEST_AND_APPROVE));
  }
  if (!have.agent.has(lc(GCS.REQUEST_AND_APPROVE_EXECUTION_SELECTOR))) rActs.push(grant(agentRole, GCS.REQUEST_AND_APPROVE_EXECUTION_SELECTOR, TxAction.SIGN_META_REQUEST_AND_APPROVE));
  if (rActs.length) {
    const r = await roleBatch(account, k, c, rActs);
    txs.roleBatch = r.hash;
    remember(stateKey, { agentRole, roleBatchTx: r.hash });
    log(stateKey, 'role batch', rActs.length, 'actions', r.hash);
  }

  // 4. cap and allowance
  const readCap = () => publicClient.readContract({ address: POLICY, abi: policyAbi, functionName: 'dailyCap', args: [account, token] });
  if ((await readCap()) !== cap) {
    const r = await asOwner(account, 'setDailyCap', POLICY, [token, cap]);
    await until(async () => (await readCap()) === cap, 'dailyCap');
    txs.setCap = r.hash;
    remember(stateKey, { cap: cap.toString(), setCapTx: r.hash });
    log(stateKey, 'cap', cap.toString(), r.hash);
  }
  const readAllowance = () => publicClient.readContract({ address: token, abi: erc20Abi, functionName: 'allowance', args: [account, POLICY] });
  if ((await readAllowance()) < maxUint256 / 2n) {
    const r = await asOwner(account, 'erc20Approve', token, [POLICY, maxUint256], erc20Abi);
    await until(async () => (await readAllowance()) >= maxUint256 / 2n, 'allowance');
    txs.approvePolicy = r.hash;
    remember(stateKey, { approvePolicyTx: r.hash });
    log(stateKey, 'policy approved for', token, r.hash);
  }
  const readVerifier = () => publicClient.readContract({ address: POLICY, abi: policyAbi, functionName: 'verifierAllowed', args: [account, k.owner.address] });
  if (!(await readVerifier())) {
    const r = await asOwner(account, 'setVerifier', POLICY, [k.owner.address, true]);
    await until(readVerifier, 'verifier allowed');
    txs.setVerifier = r.hash;
    remember(stateKey, { verifier: k.owner.address, setVerifierTx: r.hash });
    log(stateKey, 'verifier', k.owner.address, r.hash);
  }
  remember(stateKey, { policy: POLICY });
  return { account, agentRole, txs };
}

/** Remove `agent`'s role from `account` (the role created by setupLeashAccount): its wallet and grants go with it. */
export async function revokeAgent(account, agent) {
  account = getAddress(account); agent = getAddress(agent);
  const k = keys();
  const c = ctx(account, k);
  let found = null;
  for (const role of await c.R.getSupportedRoles(k.owner.address)) {
    if (SYSTEM_ROLES.has(lc(role))) continue;
    const w = (await c.R.getAuthorizedWallets(role, k.owner.address)).map(getAddress);
    if (w.includes(agent)) { found = role; break; }
  }
  if (!found) return { removedRole: null, tx: null };
  const r = await roleBatch(account, k, c, [{ actionType: RoleConfigActionType.REMOVE_ROLE, data: encodeRemoveRole(publicClient, c.rbacDefs, found) }]);
  await until(async () => !(await c.R.getSupportedRoles(k.owner.address)).map(lc).includes(lc(found)), 'role removed');
  return { removedRole: found, tx: r.hash };
}

const wethAbi = parseAbi(['function deposit() payable', 'function transfer(address,uint256) returns (bool)', 'function balanceOf(address) view returns (uint256)']);
/** The owner EOA wraps `amountWei` ETH and sends the WETH to `account`. */
export async function fundAccount(account, amountWei) {
  account = getAddress(account);
  const { owner } = keys();
  const w = walletFor(owner);
  const before = await publicClient.readContract({ address: WETH, abi: wethAbi, functionName: 'balanceOf', args: [account] });
  const wrap = await w.writeContract({ address: WETH, abi: wethAbi, functionName: 'deposit', value: amountWei });
  await publicClient.waitForTransactionReceipt({ hash: wrap });
  const send = await w.writeContract({ address: WETH, abi: wethAbi, functionName: 'transfer', args: [account, amountWei] });
  await publicClient.waitForTransactionReceipt({ hash: send });
  await until(async () => (await publicClient.readContract({ address: WETH, abi: wethAbi, functionName: 'balanceOf', args: [account] })) >= before + amountWei, 'account WETH');
  return { wrap, send };
}
