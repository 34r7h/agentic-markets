// The owner miniapp's approve and cancel path on an anvil fork of Sepolia: the agent files two over-cap requests, the
// owner relay (blox/owner-relay.mjs) prepares each meta-transaction, a wallet signs the EIP-712 payload it returns
// (here a local account standing in for the injected wallet: the same eth_signTypedData_v4 payload), and the relay
// submits it from the broadcaster. Pass: the first request reads APPROVED with its escrow Funded, the second
// CANCELLED, and a signature from a key that is not the owner is refused before any gas is spent.
//
//   anvil --fork-url https://rpc.sepolia.ethpandaops.io --port 8547 --gas-limit 1000000000 --code-size-limit 100000
//   FORK_RPC=http://127.0.0.1:8547 node test/relay-fork.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const FORK = process.env.FORK_RPC || 'http://127.0.0.1:8547';
const PORT = process.env.LEASH_RELAY_PORT || '8797';
const RELAY = `http://127.0.0.1:${PORT}`;

async function rpc(method, params = []) {
  const r = await fetch(FORK, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
}
if (!String(await rpc('web3_clientVersion')).startsWith('anvil')) throw new Error(`refusing to run: ${FORK} is not an anvil fork`);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leash-relay-'));
const bloxDir = process.env.LEASH_BLOX_DIR || path.join(REPO, 'blox');
fs.copyFileSync(path.join(REPO, 'deployments', 'sepolia-fleet.json'), path.join(tmp, 'fleet.json'));
const env = {
  SEPOLIA_RPC: FORK, BLOX_RPC_URL: FORK, LEASH_FLEET_FILE: path.join(tmp, 'fleet.json'),
  BLOX_STATE_FILE: path.join(tmp, 'state.json'), LEASH_BLOX_DIR: bloxDir, LEASH_QUIET: '1', LEASH_RELAY_PORT: PORT,
};
Object.assign(process.env, env);

const { parseUnits, generatePrivateKey } = await import('viem').then(async (v) => ({ ...v, ...(await import('viem/accounts')) }));
const { privateKeyToAccount } = await import('viem/accounts');
const cfg = await import('../src/config.js');
const leash = await import('../src/leash.js');
const common = await import(path.join(bloxDir, 'common.mjs'));
const { keyFile } = await import(path.join(bloxDir, 'keys.mjs'));
const { POLICY, policyAbi } = common;
const rd = (functionName, args) => cfg.publicClient.readContract({ address: POLICY, abi: policyAbi, functionName, args });

const gasFor = [keyFile('owner'), keyFile('broadcaster')].map((f) => common.accountFromKeyFile(f).address)
  .concat(['blox-agent.key', 'leash-scout.key'].map((k) => cfg.keyAccount(k).address));
for (const a of gasFor) await rpc('anvil_setBalance', [a, '0x8AC7230489E80000']);

const results = [];
const beat = (id, ok, detail) => { results.push({ id, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} ${id}`, JSON.stringify(detail, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))); };

const relay = spawn(process.execPath, [path.join(bloxDir, 'owner-relay.mjs')], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
let relayLog = '';
relay.stdout.on('data', (d) => { relayLog += d; });
relay.stderr.on('data', (d) => { relayLog += d; });
const post = async (p, body) => {
  const r = await fetch(`${RELAY}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { code: r.status, ...(await r.json()) };
};
try {
  for (let i = 0; i < 60 && !relayLog.includes('listening'); i++) await new Promise((r) => setTimeout(r, 500));
  if (!relayLog.includes('listening')) throw new Error(`relay did not start:\n${relayLog}`);
  const health = await fetch(`${RELAY}/health`).then((r) => r.json());
  beat('relay up, pointed at LeashPolicy', health.policy === POLICY, health);

  const buyer = leash.fleetAgent ? leash.fleetAgent('buyer') : JSON.parse(fs.readFileSync(env.LEASH_FLEET_FILE, 'utf8')).agents.buyer;
  const big = parseUnits('5', 6);
  const r1 = await leash.request({ from: 'buyer', to: 'scout.leashed.eth', amountOut: big, task: 'relay fork: approve me', ttlSec: 3600 });
  const r2 = await leash.request({ from: 'buyer', to: 'scout.leashed.eth', amountOut: big, task: 'relay fork: cancel me', ttlSec: 3600 });
  beat('agent files two over-cap requests', r1.status === 'pending' && r2.status === 'pending', { r1: r1.id, r2: r2.id });

  const owner = common.accountFromKeyFile(keyFile('owner')); // stands in for the injected wallet
  const stranger = privateKeyToAccount(generatePrivateKey());

  // A stranger's signature is refused before the broadcaster spends gas.
  const p0 = await post('/prepare', { account: buyer.account, action: 'approve', id: String(r1.id) });
  const s0 = await stranger.signTypedData(p0.typedData);
  const bad = await post('/submit', { key: p0.key, signature: s0 });
  const [, st0] = await rd('requestOf', [r1.id]);
  beat('a non-owner signature is refused', bad.code === 400 && /not the owner/.test(bad.error) && leash.REQUEST_STATUS[st0] === 'PENDING', { error: bad.error });

  const p1 = await post('/prepare', { account: buyer.account, action: 'approve', id: String(r1.id) });
  const ok1 = await post('/submit', { key: p1.key, signature: await owner.signTypedData(p1.typedData) });
  const [p, st1] = await rd('requestOf', [r1.id]);
  const eid = await rd('escrowIdFor', [buyer.account, p.taskId]);
  const esc = await leash.escrowOf(eid);
  beat('owner approves through the relay: APPROVED, escrow Funded', ok1.code === 200 && leash.REQUEST_STATUS[st1] === 'APPROVED' && esc?.status === 'Funded', { tx: ok1.hash, status: leash.REQUEST_STATUS[st1], escrow: esc?.status });

  const p2 = await post('/prepare', { account: buyer.account, action: 'cancel', id: String(r2.id) });
  const ok2 = await post('/submit', { key: p2.key, signature: await owner.signTypedData(p2.typedData) });
  const [, st2] = await rd('requestOf', [r2.id]);
  beat('owner cancels through the relay: CANCELLED', ok2.code === 200 && leash.REQUEST_STATUS[st2] === 'CANCELLED', { tx: ok2.hash, status: leash.REQUEST_STATUS[st2] });

  const again = await post('/submit', { key: p2.key, signature: '0x00' });
  beat('a used prepare key cannot be replayed', again.code === 400, { error: again.error });
} finally {
  relay.kill();
}
const passed = results.filter((r) => r.ok).length;
console.log(`relay fork: ${passed}/${results.length}`);
process.exit(passed === results.length ? 0 : 1);
