// The LEASH fleet: spawn and prune leashed agents under the parent name (SPEC 4.2).
//
// spawn(label, cap, token) gives an agent:
//   - its own key (leash-<label>.key), which signs its one-signature requests and holds its subname token;
//   - a Bloxchain BasicAccount, from blox/ (L1): agent role = LeashPolicy.pay + request only, cap set, policy approved;
//   - an ERC-8004 identity whose file names <label>.<parent>, then transferred to the account, so the identity's
//     owner and payee is the account (a transfer clears agentWallet; the escrow then pays ownerOf);
//   - <label>.<parent> in the fleet UserRegistry, with addr = the account, ENSIP-25/26/31 records, leash.policy,
//     leash.token, leash.cap and leash.consent (the account owner's EIP-712 signature, ens.js consentTypedData).
// Every step reads the chain first, so a rerun finishes a half-done spawn and never mints twice.
import fs from 'node:fs';
import path from 'node:path';
import { erc20Abi, formatEther, getAddress, labelhash, parseAbi, parseEther, parseEventLogs, parseUnits, zeroAddress } from 'viem';
import {
  BLOX_DIR, DEPLOYMENTS, FLEET_FILE, REPO, SEPOLIA, chain, ensureKey, keyAccount, publicClient as pub, readJson, send, until,
  walletFor, writeJson,
} from './config.js';
import {
  clearCalls, consentTypedData, identityAbi, leashRecords, permissionedResolverAbi, recordCalls, registrationFile,
  resolveAgentName,
} from './ens.js';

const registryAbi = parseAbi([
  'function register(string label, address owner, address registry, address resolver, uint256 roleBitmap, uint64 expiry) returns (uint256)',
  'function unregister(uint256 anyId)',
  'function getResolver(string label) view returns (address)',
  'function getTokenId(uint256 anyId) view returns (uint256)',
  'function ownerOf(uint256 tokenId) view returns (address)',
]);
const accountOwnerAbi = parseAbi(['function owner() view returns (address)']);

// What each agent key holds on its own subname: nothing. After the mint the agent key never touches its name (the
// parent's owner writes the records through its resolver and unregisters on prune, from its root roles), and any role
// here (SET_RESOLVER, SET_SUBREGISTRY, CAN_TRANSFER) would let a leaked agent key repoint or move the name.
// scripts/lock-names.mjs strips the roles names spawned before this from their agent keys.
export const AGENT_NAME_ROLES = 0n;

export function deployments() {
  const d = readJson(DEPLOYMENTS);
  if (!d.contracts?.LeashPolicy?.address) throw new Error(`no LeashPolicy in ${DEPLOYMENTS}`);
  return {
    policy: getAddress(d.contracts.LeashPolicy.address),
    policyAbi: d.contracts.LeashPolicy.abi,
    tokens: { WETH: getAddress(d.external.WETH), USDC: getAddress(d.external.USDC) },
  };
}

export const fleetState = () => readJson(FLEET_FILE);
const saveFleet = (f) => writeJson(FLEET_FILE, f);

/**
 * The five payer checks for `name`, read from chain now, anchored to this fleet: the name must sit directly under the
 * fleet file's parent and name the deployed LeashPolicy with its on-chain cap. Every payer path goes through here.
 * `client` defaults to the Sepolia client (a test passes a reader that fakes a lookalike's records).
 */
export function resolveAgent(name, { client = pub } = {}) {
  return resolveAgentName({
    client, name, chainId: chain.id, registry: SEPOLIA.identity, parent: fleetState().parent?.name, policy: deployments().policy,
  });
}

function tokenAddress(token) {
  const { tokens } = deployments();
  if (tokens[String(token).toUpperCase()]) return tokens[String(token).toUpperCase()];
  return getAddress(token);
}

/** The blox/ half (L1): setupLeashAccount and revokeAgent, when that module is on disk. */
async function bloxModule() {
  const f = path.join(BLOX_DIR, 'leash-account.mjs');
  return fs.existsSync(f) ? import(f) : null;
}

/**
 * Spawns (or finishes spawning) `label`. `cap` is in whole units of `token` (e.g. '0.002' WETH). `account` skips the
 * blox step and uses an existing BasicAccount. Returns the fleet entry and the five payer checks read back.
 */
export async function spawn({ label, cap, token = 'USDC', description, account, agentKeyFile, log = console.log }) {
  const fleet = fleetState();
  const parent = fleet.parent;
  if (!parent?.registry || !parent?.resolver) throw new Error('no parent name yet: run scripts/ens-parent.mjs');
  const name = `${label}.${parent.name}`;
  const { policy } = deployments();
  const tokenAddr = tokenAddress(token);
  const decimals = await pub.readContract({ address: tokenAddr, abi: erc20Abi, functionName: 'decimals' });
  const capUnits = parseUnits(String(cap), decimals);
  const a = (fleet.agents ||= {})[label] ||= { name };
  const save = () => saveFleet(fleet);

  const nameOwner = keyAccount('demo.key'); // holds the parent, its registry roots and its resolver roles
  const accountOwner = keyAccount('blox-owner.key');
  a.agentKeyFile ||= agentKeyFile || `leash-${label}.key`;
  const agentKey = ensureKey(a.agentKeyFile);
  a.agentKey = agentKey.address; save();

  // 0. gas for the agent key (it registers its identity and later signs requests the broadcaster submits)
  if ((await pub.getBalance({ address: agentKey.address })) < parseEther('0.0002')) {
    const hash = await walletFor(nameOwner).sendTransaction({ to: agentKey.address, value: parseEther('0.0005') });
    await pub.waitForTransactionReceipt({ hash });
    await until(async () => (await pub.getBalance({ address: agentKey.address })) > 0n, 'agent gas');
    log('funded agent key', agentKey.address);
  }

  // 1. the account (blox/, L1). An existing account goes through setup too (idempotent, chain read first): a pruned
  //    label's account had its agent role removed, and re-spawning it must grant the role again.
  if (account) a.account = getAddress(account);
  const blox = await bloxModule();
  if (!a.account && !blox?.setupLeashAccount) {
    save();
    return { entry: a, pending: 'account: blox/leash-account.mjs (setupLeashAccount) is not on disk yet; pass --account' };
  }
  if (blox?.setupLeashAccount) {
    const r = await blox.setupLeashAccount({ agent: agentKey.address, cap: capUnits, token: tokenAddr, stateKey: label, account: a.account });
    if (a.account && getAddress(r.account) !== a.account) throw new Error(`blox state for ${label} holds ${r.account}, not ${a.account}`);
    a.account = getAddress(r.account);
    if (Object.keys(r.txs).length) a.accountTxs = r.txs;
    save();
  } else log('NOTE: blox/leash-account.mjs is not on disk; the agent role on', a.account, 'is not checked');
  const owner = getAddress(await pub.readContract({ address: a.account, abi: accountOwnerAbi, functionName: 'owner' }));
  if (owner !== accountOwner.address) throw new Error(`account ${a.account} is owned by ${owner}, not blox-owner.key`);

  // 2. ERC-8004 identity: register, write the file with its own agentId, then hand the identity to the account
  const agentWallet = walletFor(agentKey);
  if (!a.agentId) {
    const rc = await send(agentWallet, {
      address: SEPOLIA.identity, abi: identityAbi, functionName: 'register',
      args: [registrationFile({ chainId: chain.id, registry: SEPOLIA.identity, name, description })],
    });
    const [ev] = parseEventLogs({ abi: identityAbi, eventName: 'Registered', logs: rc.logs });
    a.agentId = ev.args.agentId.toString();
    a.registerTx = rc.transactionHash;
    save();
    log('ERC-8004 agent', a.agentId);
  }
  const agentId = BigInt(a.agentId);
  const wantUri = registrationFile({ chainId: chain.id, registry: SEPOLIA.identity, name, description, agentId });
  let idOwner = getAddress(await until(() => pub.readContract({ address: SEPOLIA.identity, abi: identityAbi, functionName: 'ownerOf', args: [agentId] }), 'identity owner'));
  if (idOwner === agentKey.address) {
    if ((await pub.readContract({ address: SEPOLIA.identity, abi: identityAbi, functionName: 'tokenURI', args: [agentId] })) !== wantUri) {
      const rc = await send(agentWallet, { address: SEPOLIA.identity, abi: identityAbi, functionName: 'setAgentURI', args: [agentId, wantUri] });
      a.uriTx = rc.transactionHash; save();
    }
    // transferFrom, not safeTransferFrom: a BasicAccount has no onERC721Received. The transfer clears agentWallet.
    const rc = await send(agentWallet, { address: SEPOLIA.identity, abi: identityAbi, functionName: 'transferFrom', args: [agentKey.address, a.account, agentId] });
    a.identityTransferTx = rc.transactionHash; save();
    idOwner = getAddress(await until(async () => {
      const o = await pub.readContract({ address: SEPOLIA.identity, abi: identityAbi, functionName: 'ownerOf', args: [agentId] });
      return getAddress(o) === a.account ? o : null;
    }, 'identity moved to the account'));
    log('identity', a.agentId, 'now owned by', a.account);
  }
  if (idOwner !== a.account) throw new Error(`identity ${a.agentId} is owned by ${idOwner}, not the account`);

  // 3. the subname, its token held by the agent key (an ENSv2 name token cannot be minted to a BasicAccount)
  const ownerWallet = walletFor(nameOwner);
  const resolverNow = await pub.readContract({ address: parent.registry, abi: registryAbi, functionName: 'getResolver', args: [label] });
  if (resolverNow === zeroAddress) {
    const rc = await send(ownerWallet, {
      address: parent.registry, abi: registryAbi, functionName: 'register',
      args: [label, agentKey.address, zeroAddress, parent.resolver, AGENT_NAME_ROLES, BigInt(parent.expiry)],
    });
    a.subnameTx = rc.transactionHash; save();
    log('registered', name);
  }

  // 4. consent, signed by the account's owner over (name, account, token, cap) under the policy's domain
  const consent = await walletFor(accountOwner).signTypedData(consentTypedData({ chainId: chain.id, policy, name, account: a.account, token: tokenAddr, cap: capUnits }));

  // 5. the records, one multicall
  const records = leashRecords({
    chainId: chain.id, registry: SEPOLIA.identity, agentId, name, description, account: a.account,
    policy, token: tokenAddr, cap: capUnits, consent,
    paymentPreference: [{ chainId: chain.id, address: deployments().tokens.USDC }],
  });
  const current = await resolveAgent(name);
  if (!current.verified || current.leash.cap !== capUnits || current.leash.token !== tokenAddr || current.leash.policy !== policy) {
    const rc = await send(ownerWallet, { address: parent.resolver, abi: permissionedResolverAbi, functionName: 'multicall', args: [recordCalls(name, records)] });
    a.recordsTx = rc.transactionHash; save();
    log('records written', rc.transactionHash);
  }
  Object.assign(a, { token: tokenAddr, cap: capUnits.toString(), decimals, policy, spawnedAt: a.spawnedAt || new Date().toISOString() });
  // a re-spawn: the role is granted again above, so the next prune must revoke it again
  delete a.prunedAt; delete a.roleRevokedTx;
  save();

  const checks = await until(async () => {
    const r = await resolveAgent(name);
    return r.verified ? r : null;
  }, `${name} to verify`, 15, 3000).catch(() => resolveAgent(name));
  const { policyAbi } = deployments();
  const capOnChain = await pub.readContract({ address: policy, abi: policyAbi, functionName: 'dailyCap', args: [a.account, tokenAddr] }).catch(() => null);
  if (capOnChain !== capUnits) log(`NOTE: ${name}'s leash.cap record is ${capUnits}, LeashPolicy.dailyCap is ${capOnChain}: blox setup sets the on-chain cap`);
  return { entry: a, checks, capOnChain };
}

/**
 * Prunes `label`: revokes the agent role on its account (blox/), clears every record, and unregisters the subname.
 * The ERC-8004 identity and its reputation stay with the account: history is not erased.
 */
export async function prune({ label, log = console.log }) {
  const fleet = fleetState();
  const parent = fleet.parent;
  const a = fleet.agents?.[label];
  if (!a) throw new Error(`no agent ${label} in the fleet`);
  const name = `${label}.${parent.name}`;
  const nameOwner = walletFor(keyAccount('demo.key'));

  if (a.account && a.agentKey && !a.roleRevokedTx) {
    const blox = await bloxModule();
    if (blox?.revokeAgent) {
      // revokeAgent answers { removedRole, tx }: record the tx only when a role was found and removed
      const r = await blox.revokeAgent(a.account, a.agentKey);
      if (r.tx) {
        a.roleRevokedTx = r.tx;
        log('agent role', r.removedRole, 'revoked on', a.account, r.tx);
      } else log('no role on', a.account, 'holds', a.agentKey, '(already revoked)');
      saveFleet(fleet);
    } else log('PENDING: blox/leash-account.mjs revokeAgent is not on disk; the agent role on', a.account, 'is still granted');
  }
  const rc = await send(nameOwner, {
    address: parent.resolver, abi: permissionedResolverAbi, functionName: 'multicall',
    args: [clearCalls(name, { chainId: chain.id, registry: SEPOLIA.identity, agentId: a.agentId })],
  });
  a.clearTx = rc.transactionHash;
  const resolverNow = await pub.readContract({ address: parent.registry, abi: registryAbi, functionName: 'getResolver', args: [label] });
  if (resolverNow !== zeroAddress) {
    const u = await send(nameOwner, { address: parent.registry, abi: registryAbi, functionName: 'unregister', args: [BigInt(labelhash(label))] });
    a.unregisterTx = u.transactionHash;
  }
  a.prunedAt = new Date().toISOString();
  saveFleet(fleet);
  const after = await resolveAgent(name);
  return { entry: a, verifiedAfter: after.verified, addressAfter: after.address };
}

/** ERC-8004 reputation summary for an agent: the count and sum of feedback values the escrow wrote. */
export async function reputationOf(agentId) {
  const abi = parseAbi(['function getSummary(uint256 agentId, address[] clientAddresses, string tag1, string tag2) view returns (uint64 count, int128 summaryValue, uint8 summaryValueDecimals)']);
  const [count, value, dec] = await pub.readContract({ address: SEPOLIA.reputation, abi, functionName: 'getSummary', args: [BigInt(agentId), [SEPOLIA.escrow], 'proofpay', ''] });
  return { count, average: count ? Number(value) / 10 ** dec : 0 };
}

export const fmtEth = formatEther;
