// Step 1 of naming agents on Ethereum Sepolia (ENSv2): deploy an owned Permissioned Resolver through the
// VerifiableFactory, register <label>.eth (commit-reveal, paid in the testnet's MockUSDC) pointing at it, then
// prove wildcard subname records resolve through the Universal Resolver. Step 2 is ens-setup.mjs.
// Idempotent; state in ~/.config/proofpay-ethglobal/ens-state.json. The name owner's key is demo.key there.
//
//   node scripts/ens-register.mjs [label]        (default proofpay-agents)
// Step 1b, ens-subnames.mjs, then registers each agent label in a UserRegistry under the name.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createPublicClient, createWalletClient, http, parseAbi, keccak256, encodeAbiParameters, stringToHex,
  encodeFunctionData, toHex, parseEventLogs, zeroAddress, zeroHash,
} from 'viem';
import { sepolia } from 'viem/chains';
import { normalize, packetToBytes } from 'viem/ens';
import { privateKeyToAccount } from 'viem/accounts';

const DIR = path.join(os.homedir(), '.config/proofpay-ethglobal');
const STATE = path.join(DIR, 'ens-state.json');
const state = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, 'utf8')) : {};
const save = () => fs.writeFileSync(STATE, JSON.stringify(state, null, 2), { mode: 0o600 });

const A = {
  registrar: '0xf633e7fc17e2bbe0d0965d18ec1821dcb754a3d3',
  registry: '0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4',
  factory: '0xda70306c98e97ece36f997a21368e53298572991',
  resolverImpl: '0x115eb53f0c60696633855f90b138178fb40b2b2c',
  usdc: '0x240b0316df57887dbbe58b586508b19e633a14aa',
};
const RPC = process.env.SEPOLIA_RPC || 'https://ethereum-sepolia-rpc.publicnode.com';
const account = privateKeyToAccount(fs.readFileSync(path.join(DIR, 'demo.key'), 'utf8').trim());
const pub = createPublicClient({ chain: sepolia, transport: http(RPC) });
const wal = createWalletClient({ chain: sepolia, transport: http(RPC), account });

const usdcAbi = parseAbi(['function mint(address,uint256)', 'function approve(address,uint256) returns (bool)', 'function balanceOf(address) view returns (uint256)']);
const regAbi = parseAbi([
  'function isAvailable(string) view returns (bool)',
  'function getRegisterPrice(string,uint64,address) view returns (uint256,uint256)',
  'function makeCommitment(string,address,bytes32,address,address,uint64,bytes32) pure returns (bytes32)',
  'function commit(bytes32)',
  'function commitmentAt(bytes32) view returns (uint64)',
  'function register(string,address,bytes32,address,address,uint64,address,bytes32) returns (uint256)',
]);
const facAbi = parseAbi([
  'function deployProxy(address,uint256,bytes) returns (address)',
  'function predictProxyAddress(address,uint256) view returns (address)',
  'event ProxyDeployed(address indexed sender, address indexed proxyAddress, uint256 salt, address implementation)',
]);
const resAbi = parseAbi([
  'function initialize((address account, uint256 roleBitmap)[] grants, bytes[] calls)',
  'function setText(bytes,string,string)',
  'function multicall(bytes[]) returns (bytes[])',
]);

const ROLES = [0, 4, 8, 12, 16, 20, 24, 28, 120, 124];
const ALL_ROLES = ROLES.reduce((m, r) => m | (1n << BigInt(r)) | (1n << BigInt(r + 128)), 0n);

async function send(address, abi, functionName, args) {
  const hash = await wal.writeContract({ address, abi, functionName, args });
  const rc = await pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
  if (rc.status !== 'success') throw new Error(`${functionName} reverted ${hash}`);
  console.log(functionName, hash);
  return rc;
}

const label = process.argv[2] || state.label || 'proofpay-agents';
state.label = label;

// 1. Resolver
const salt = BigInt(keccak256(encodeAbiParameters(
  [{ type: 'bytes32' }, { type: 'address' }, { type: 'uint256' }],
  [keccak256(stringToHex('OwnedResolver')), account.address, 0n])));
const predicted = await pub.readContract({ address: A.factory, abi: facAbi, functionName: 'predictProxyAddress', args: [account.address, salt] });
if (!(await pub.getCode({ address: predicted }))) {
  const init = encodeFunctionData({ abi: resAbi, functionName: 'initialize', args: [[{ account: account.address, roleBitmap: ALL_ROLES }], []] });
  const rc = await send(A.factory, facAbi, 'deployProxy', [A.resolverImpl, salt, init]);
  const [log] = parseEventLogs({ abi: facAbi, eventName: 'ProxyDeployed', logs: rc.logs });
  console.log('resolver deployed', log.args.proxyAddress, 'predicted', predicted);
}
state.resolver = predicted; save();

// 2. Name
const duration = 31536000n;
const available = await pub.readContract({ address: A.registrar, abi: regAbi, functionName: 'isAvailable', args: [label] });
if (available) {
  const [base, premium] = await pub.readContract({ address: A.registrar, abi: regAbi, functionName: 'getRegisterPrice', args: [label, duration, A.usdc] });
  const price = base + premium;
  console.log('price', price);
  const bal = await pub.readContract({ address: A.usdc, abi: usdcAbi, functionName: 'balanceOf', args: [account.address] });
  if (bal < price) await send(A.usdc, usdcAbi, 'mint', [account.address, price * 2n]);
  await send(A.usdc, usdcAbi, 'approve', [A.registrar, price]);
  state.secret ||= keccak256(stringToHex(`${label}:${Date.now()}:${Math.random()}`)); save();
  const args = [label, account.address, state.secret, zeroAddress, predicted, duration, zeroHash];
  const c = await pub.readContract({ address: A.registrar, abi: regAbi, functionName: 'makeCommitment', args });
  const at = await pub.readContract({ address: A.registrar, abi: regAbi, functionName: 'commitmentAt', args: [c] });
  if (at === 0n) await send(A.registrar, regAbi, 'commit', [c]);
  console.log('waiting 70s for MIN_COMMITMENT_AGE');
  await new Promise((r) => setTimeout(r, 70_000));
  await send(A.registrar, regAbi, 'register', [label, account.address, state.secret, zeroAddress, predicted, duration, A.usdc, zeroHash]);
} else console.log(label, 'not available (already ours?)');
state.name = `${label}.eth`; save();

// 3. Wildcard subname record, read back through the Universal Resolver
const sub = normalize(`spike.${label}.eth`);
await send(predicted, resAbi, 'setText', [toHex(packetToBytes(sub)), 'description', 'ProofPay ENS wildcard check (self-test)']);
console.log('read', sub, '=>', await pub.getEnsText({ name: sub, key: 'description' }));
console.log('parent resolver', await pub.getEnsResolver({ name: `${label}.eth` }));
