// The LEASH parent name on Ethereum Sepolia (ENSv2), so every agent is <label>.leashed.eth:
//   1. reuse (or deploy) the owner's Permissioned Resolver through the VerifiableFactory;
//   2. register leashed.eth through the ENSv2 ETHRegistrar (commit, wait, register; paid in the testnet's MockUSDC);
//   3. deploy a UserRegistry proxy for the fleet and hang it under the parent (setSubregistry + setParent).
// Idempotent: each step reads the chain first. Addresses go to deployments/sepolia-fleet.json; the commit secret stays
// in the key directory. The owner is demo.key, a maintainer key; every transaction is a self-test among our own keys.
//
//   node scripts/ens-parent.mjs [label]          (default leashed)
import fs from 'node:fs';
import path from 'node:path';
import {
  encodeAbiParameters, encodeFunctionData, keccak256, labelhash, parseAbi, stringToHex, zeroAddress, zeroHash,
} from 'viem';
import { FLEET_FILE, KEY_DIR, SEPOLIA, keyAccount, publicClient as pub, readJson, send, until, walletFor, writeJson } from '../src/config.js';

const E = SEPOLIA.ens;
const owner = keyAccount('demo.key');
const wal = walletFor(owner);
const label = process.argv[2] || readJson(FLEET_FILE).parent?.label || 'leashed';
const fleet = readJson(FLEET_FILE);
const parent = (fleet.parent ||= { label });
if (parent.label !== label) throw new Error(`fleet file already names parent ${parent.label}.eth`);
const save = () => writeJson(FLEET_FILE, fleet);
const log = (...a) => console.log('[ens-parent]', ...a);

const facAbi = parseAbi([
  'function deployProxy(address,uint256,bytes) returns (address)',
  'function predictProxyAddress(address,uint256) view returns (address)',
]);
const resAbi = parseAbi(['function initialize((address account, uint256 roleBitmap)[] grants, bytes[] calls)']);
const registrarAbi = parseAbi([
  'function isAvailable(string) view returns (bool)',
  'function getRegisterPrice(string,uint64,address) view returns (uint256,uint256)',
  'function makeCommitment(string,address,bytes32,address,address,uint64,bytes32) pure returns (bytes32)',
  'function commit(bytes32)',
  'function commitmentAt(bytes32) view returns (uint64)',
  'function register(string,address,bytes32,address,address,uint64,address,bytes32) returns (uint256)',
]);
const regAbi = parseAbi([
  'struct Grant { address account; uint256 roleBitmap; }',
  'function initialize(Grant[] grants)',
  'function setSubregistry(uint256 anyId, address registry)',
  'function setParent(address parent, string label)',
  'function getSubregistry(string label) view returns (address)',
  'function getResolver(string label) view returns (address)',
  'function getExpiry(uint256 anyId) view returns (uint64)',
  'function getTokenId(uint256 anyId) view returns (uint256)',
  'function ownerOf(uint256 tokenId) view returns (address)',
]);
const usdcAbi = parseAbi(['function mint(address,uint256)', 'function approve(address,uint256) returns (bool)', 'function balanceOf(address) view returns (uint256)']);

// RegistryRolesLib bits: REGISTRAR 0, REGISTER_RESERVED 4, SET_PARENT 8, UNREGISTER 12, RENEW 16, SET_SUBREGISTRY 20,
// SET_RESOLVER 24, CAN_TRANSFER 28 (admin only), SET_URI 36, CAN_NAME 120, UPGRADE 124; admin = role << 128.
const bit = (n) => 1n << BigInt(n);
const withAdmin = (n) => bit(n) | bit(n + 128);
const RESOLVER_ROLES = [0, 4, 8, 12, 16, 20, 24, 28, 120, 124].reduce((m, r) => m | withAdmin(r), 0n);
const ROOT_ROLES = [0, 4, 8, 12, 16, 20, 24, 36, 124].reduce((m, r) => m | withAdmin(r), bit(28 + 128));

const saltFor = (kind, n) => BigInt(keccak256(encodeAbiParameters(
  [{ type: 'bytes32' }, { type: 'address' }, { type: 'uint256' }], [keccak256(stringToHex(kind)), owner.address, n])));

// 1. Resolver (the owner's first OwnedResolver; one resolver serves every name it is pointed at)
const resolver = await pub.readContract({ address: E.factory, abi: facAbi, functionName: 'predictProxyAddress', args: [owner.address, saltFor('OwnedResolver', 0n)] });
if (!(await pub.getCode({ address: resolver }))) {
  const init = encodeFunctionData({ abi: resAbi, functionName: 'initialize', args: [[{ account: owner.address, roleBitmap: RESOLVER_ROLES }], []] });
  const rc = await send(wal, { address: E.factory, abi: facAbi, functionName: 'deployProxy', args: [E.resolverImpl, saltFor('OwnedResolver', 0n), init] });
  parent.resolver_tx = rc.transactionHash;
  log('resolver deployed', resolver);
}
parent.resolver = resolver; save();

// 2. The name
const secretFile = path.join(KEY_DIR, `ens-commit-${label}.secret`);
if (!fs.existsSync(secretFile)) fs.writeFileSync(secretFile, `${keccak256(stringToHex(`${label}:${Date.now()}:${Math.random()}`))}\n`, { mode: 0o600 });
const secret = fs.readFileSync(secretFile, 'utf8').trim();
const duration = 31_536_000n;
const tokenOfLabel = () => pub.readContract({ address: E.ethRegistry, abi: regAbi, functionName: 'getTokenId', args: [BigInt(labelhash(label))] });
const holder = async () => pub.readContract({ address: E.ethRegistry, abi: regAbi, functionName: 'ownerOf', args: [await tokenOfLabel()] }).catch(() => zeroAddress);
if ((await holder()).toLowerCase() !== owner.address.toLowerCase()) {
  const available = await pub.readContract({ address: E.registrar, abi: registrarAbi, functionName: 'isAvailable', args: [label] });
  if (!available) throw new Error(`${label}.eth is taken by ${await holder()}; fall back to proofpay-agents (SPEC 4.2)`);
  const [base, premium] = await pub.readContract({ address: E.registrar, abi: registrarAbi, functionName: 'getRegisterPrice', args: [label, duration, E.mockUsdc] });
  const price = base + premium;
  const bal = await pub.readContract({ address: E.mockUsdc, abi: usdcAbi, functionName: 'balanceOf', args: [owner.address] });
  if (bal < price) await send(wal, { address: E.mockUsdc, abi: usdcAbi, functionName: 'mint', args: [owner.address, price * 2n] });
  await send(wal, { address: E.mockUsdc, abi: usdcAbi, functionName: 'approve', args: [E.registrar, price] });
  const commitArgs = [label, owner.address, secret, zeroAddress, resolver, duration, zeroHash];
  const c = await pub.readContract({ address: E.registrar, abi: registrarAbi, functionName: 'makeCommitment', args: commitArgs });
  if ((await pub.readContract({ address: E.registrar, abi: registrarAbi, functionName: 'commitmentAt', args: [c] })) === 0n) {
    const rc = await send(wal, { address: E.registrar, abi: registrarAbi, functionName: 'commit', args: [c] });
    parent.commit_tx = rc.transactionHash; save();
  }
  log('waiting 70s for the commitment to mature');
  await new Promise((r) => setTimeout(r, 70_000));
  const rc = await send(wal, { address: E.registrar, abi: registrarAbi, functionName: 'register', args: [label, owner.address, secret, zeroAddress, resolver, duration, E.mockUsdc, zeroHash] });
  parent.register_tx = rc.transactionHash;
  log('registered', `${label}.eth`, rc.transactionHash);
}
parent.name = `${label}.eth`;
parent.owner = owner.address;
save();

// 3. The fleet's UserRegistry under the parent. Salt nonce 1: nonce 0 is the owner's earlier registry.
const registry = await pub.readContract({ address: E.factory, abi: facAbi, functionName: 'predictProxyAddress', args: [owner.address, saltFor('UserRegistry', 1n)] });
if (!(await pub.getCode({ address: registry }))) {
  const init = encodeFunctionData({ abi: regAbi, functionName: 'initialize', args: [[{ account: owner.address, roleBitmap: ROOT_ROLES }]] });
  const rc = await send(wal, { address: E.factory, abi: facAbi, functionName: 'deployProxy', args: [E.userRegistryImpl, saltFor('UserRegistry', 1n), init] });
  parent.registry_tx = rc.transactionHash;
  await until(() => pub.getCode({ address: registry }), 'UserRegistry code');
  log('UserRegistry', registry);
}
parent.registry = registry; save();
const sub = await pub.readContract({ address: E.ethRegistry, abi: regAbi, functionName: 'getSubregistry', args: [label] });
if (sub.toLowerCase() !== registry.toLowerCase()) {
  const rc = await send(wal, { address: E.ethRegistry, abi: regAbi, functionName: 'setSubregistry', args: [BigInt(labelhash(label)), registry] });
  parent.subregistry_tx = rc.transactionHash; save();
}
if (!parent.parent_tx) {
  const rc = await send(wal, { address: registry, abi: regAbi, functionName: 'setParent', args: [E.ethRegistry, label] });
  parent.parent_tx = rc.transactionHash; save();
}
parent.expiry = (await pub.readContract({ address: E.ethRegistry, abi: regAbi, functionName: 'getExpiry', args: [BigInt(labelhash(label))] })).toString();
save();

console.log(JSON.stringify({
  name: parent.name,
  holder: await holder(),
  resolver: await pub.getEnsResolver({ name: parent.name }),
  subregistry: await pub.readContract({ address: E.ethRegistry, abi: regAbi, functionName: 'getSubregistry', args: [label] }),
  expiry: new Date(Number(parent.expiry) * 1000).toISOString(),
}, null, 2));
