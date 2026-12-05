// Step 1b of naming agents on Ethereum Sepolia (ENSv2): make the fleet a real subtree of the parent name.
//   1. deploy a UserRegistry proxy (VerifiableFactory) owned by the parent name's owner;
//   2. set it as proofpay-agents.eth's subregistry on the ETHRegistry, and its canonical parent;
//   3. register each agent's label in it, owned by the agent's own key (an ERC-1155 name token), resolving through
//      the parent's Permissioned Resolver, expiring with the parent.
// After this, scout.proofpay-agents.eth is a registered name whose token the scout agent holds, not a wildcard record.
// Idempotent; state in ~/.config/proofpay-ethglobal/ens-state.json. Every transaction is among the maintainers' own
// keys (a self-test). Run after ens-register.mjs, before or after ens-setup.mjs (records do not move).
//
//   node scripts/ens-subnames.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createPublicClient, createWalletClient, http, parseAbi, keccak256, encodeAbiParameters, stringToHex,
  encodeFunctionData, parseEventLogs, zeroAddress, labelhash,
} from 'viem';
import { sepolia } from 'viem/chains';
import { privateKeyToAccount } from 'viem/accounts';

const DIR = path.join(os.homedir(), '.config/proofpay-ethglobal');
const STATE = path.join(DIR, 'ens-state.json');
const state = JSON.parse(fs.readFileSync(STATE, 'utf8'));
const save = () => fs.writeFileSync(STATE, JSON.stringify(state, null, 2), { mode: 0o600 });
const key = (f) => privateKeyToAccount(fs.readFileSync(path.join(DIR, f), 'utf8').trim());

// ENSv2 on Sepolia, from https://docs.ens.domains (deployments), checked against Sourcify-verified ABIs on 2026-12-05.
const A = {
  ethRegistry: '0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4',
  factory: '0xda70306c98e97ece36f997a21368e53298572991',
  userRegistryImpl: '0x0822d199699f0a9d378617817a1439663234a126',
};
const RPC = process.env.SEPOLIA_RPC || 'https://ethereum-sepolia-rpc.publicnode.com';
const owner = key('demo.key');
const pub = createPublicClient({ chain: sepolia, transport: http(RPC) });
const wal = createWalletClient({ chain: sepolia, transport: http(RPC), account: owner });

const facAbi = parseAbi([
  'function deployProxy(address,uint256,bytes) returns (address)',
  'function predictProxyAddress(address,uint256) view returns (address)',
  'event ProxyDeployed(address indexed sender, address indexed proxyAddress, uint256 salt, address implementation)',
]);
const regAbi = parseAbi([
  'struct Grant { address account; uint256 roleBitmap; }',
  'function initialize(Grant[] grants)',
  'function register(string label, address owner, address registry, address resolver, uint256 roleBitmap, uint64 expiry) returns (uint256)',
  'function setSubregistry(uint256 anyId, address registry)',
  'function setParent(address parent, string label)',
  'function getSubregistry(string label) view returns (address)',
  'function getResolver(string label) view returns (address)',
  'function getExpiry(uint256 anyId) view returns (uint64)',
  'function ownerOf(uint256 tokenId) view returns (address)',
  'function getTokenId(uint256 anyId) view returns (uint256)',
]);

// RegistryRolesLib: REGISTRAR 0, REGISTER_RESERVED 4, SET_PARENT 8, UNREGISTER 12, RENEW 16, SET_SUBREGISTRY 20,
// SET_RESOLVER 24, CAN_TRANSFER (admin only) 28, SET_URI 36, CAN_NAME 120, UPGRADE 124; admin = role << 128.
const bit = (n) => 1n << BigInt(n);
const withAdmin = (n) => bit(n) | bit(n + 128);
const ROOT_ROLES = [0, 4, 8, 12, 16, 20, 24, 36, 124].reduce((m, r) => m | withAdmin(r), bit(28 + 128));
// What each agent holds on its own name: point it at another resolver or registry, and move the token.
const AGENT_ROLES = withAdmin(20) | withAdmin(24) | bit(28 + 128);

async function send(address, abi, functionName, args) {
  const hash = await wal.writeContract({ address, abi, functionName, args });
  const rc = await pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
  if (rc.status !== 'success') throw new Error(`${functionName} reverted ${hash}`);
  console.log(functionName, hash);
  return rc;
}

const parentLabel = state.label;
state.subnames ||= {};

// 1. UserRegistry proxy
const salt = BigInt(keccak256(encodeAbiParameters(
  [{ type: 'bytes32' }, { type: 'address' }, { type: 'uint256' }],
  [keccak256(stringToHex('UserRegistry')), owner.address, 0n])));
const registry = await pub.readContract({ address: A.factory, abi: facAbi, functionName: 'predictProxyAddress', args: [owner.address, salt] });
if (!(await pub.getCode({ address: registry }))) {
  const init = encodeFunctionData({ abi: regAbi, functionName: 'initialize', args: [[{ account: owner.address, roleBitmap: ROOT_ROLES }]] });
  const rc = await send(A.factory, facAbi, 'deployProxy', [A.userRegistryImpl, salt, init]);
  const [log] = parseEventLogs({ abi: facAbi, eventName: 'ProxyDeployed', logs: rc.logs });
  state.subnames.registry_tx = rc.transactionHash;
  console.log('UserRegistry', log.args.proxyAddress, 'predicted', registry);
}
state.subnames.registry = registry; save();

// 2. Hang it under the parent name
const current = await pub.readContract({ address: A.ethRegistry, abi: regAbi, functionName: 'getSubregistry', args: [parentLabel] });
if (current.toLowerCase() !== registry.toLowerCase()) {
  const rc = await send(A.ethRegistry, regAbi, 'setSubregistry', [BigInt(labelhash(parentLabel)), registry]);
  state.subnames.subregistry_tx = rc.transactionHash;
  const rp = await send(registry, regAbi, 'setParent', [A.ethRegistry, parentLabel]);
  state.subnames.parent_tx = rp.transactionHash;
  save();
}
const expiry = await pub.readContract({ address: A.ethRegistry, abi: regAbi, functionName: 'getExpiry', args: [BigInt(labelhash(parentLabel))] });

// 3. One registered subname per agent, owned by the agent's key
for (const [label, keyFile] of [['scout', 'agent-scout.key'], ['forge', 'agent-forge.key']]) {
  const agent = key(keyFile);
  const s = (state.subnames[label] ||= {});
  const resolverNow = await pub.readContract({ address: registry, abi: regAbi, functionName: 'getResolver', args: [label] });
  if (resolverNow === zeroAddress) {
    const rc = await send(registry, regAbi, 'register', [label, agent.address, zeroAddress, state.resolver, AGENT_ROLES, expiry]);
    s.register_tx = rc.transactionHash;
    save();
  }
  const tokenId = await pub.readContract({ address: registry, abi: regAbi, functionName: 'getTokenId', args: [BigInt(labelhash(label))] });
  const holder = await pub.readContract({ address: registry, abi: regAbi, functionName: 'ownerOf', args: [tokenId] });
  const name = `${label}.${state.name}`;
  const addr = await pub.getEnsAddress({ name });
  s.owner = holder; save();
  console.log(name, JSON.stringify({ tokenHolder: holder, agentKey: agent.address, resolvesTo: addr, resolver: await pub.getEnsResolver({ name }) }));
  if (holder.toLowerCase() !== agent.address.toLowerCase()) process.exitCode = 1;
}
