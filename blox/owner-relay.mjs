// The owner miniapp's relay: the owner's injected wallet signs a Bloxchain meta-transaction (EIP-712,
// eth_signTypedData_v4) for LeashPolicy.approve(id) or cancel(id); this relay builds the unsigned meta-transaction and,
// once signed, submits it from the broadcaster key, which pays the gas. The relay never holds the owner key: it only
// checks that the signature recovers to the account's owner() before it spends the broadcaster's gas.
//
// It serves only the team's own governed accounts (deployments/sepolia.json leashAccounts and the fleet file), caps the
// outer gas, re-checks the request at submit, sends one transaction at a time, answers only allowed browser origins on a
// loopback Host, and tells a caller only errors it raised itself; everything else is logged here and answered generically.
//
//   node owner-relay.mjs            listens on 127.0.0.1:8787 (LEASH_RELAY_PORT)
//   POST /prepare {account, action: 'approve'|'cancel', id}  -> {key, signer, typedData}
//   POST /submit  {key, signature}                            -> {hash, outcomes}
//   GET  /health                                              -> {broadcaster, balanceWei, chainId, policy}
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { encodeFunctionData, getAddress, parseAbi, recoverTypedDataAddress } from 'viem';
import { GuardController, MetaTransactionSigner, TxAction, GUARD_CONTROLLER_FUNCTION_SELECTORS as GCS } from '@bloxchain/sdk';
import { keyFile } from './keys.mjs';
import {
  chain, publicClient, POLICY, policyAbi, FN, DEPLOY, accountFromKeyFile, walletFor, bigintJson, until,
} from './common.mjs';
import { waitForTransactionAndAssertInner, readInnerOutcomes } from '@bloxchain/sdk';

const PORT = Number(process.env.LEASH_RELAY_PORT || 8787);
const HOST = process.env.LEASH_RELAY_HOST || '127.0.0.1';
const ACTIONS = { approve: FN.approveRequest, cancel: FN.cancel };
// Measured on Sepolia: owner approve with swap and escrow 2,233,863 gas, cancel 1,199,750. A call that needs more is not ours.
// The governed call costs ~2.2M (approve) and ~1.2M (cancel); estimate it, add 25%, and refuse above this ceiling.
const RELAY_GAS = BigInt(process.env.LEASH_RELAY_GAS || 4_000_000);
const MAX_PENDING = 64;
// The console's local build, its GitHub Pages copy and its handoff miniapp copy. Every one of them can only ask: the relay
// still submits nothing the account's owner() did not sign in their own wallet.
const ORIGINS = new Set((process.env.LEASH_RELAY_ORIGIN || 'http://127.0.0.1:8790,http://localhost:8790,https://34r7h.github.io,https://handoff.lol').split(',').map((s) => s.trim()).filter(Boolean));
const HOSTS = new Set([`127.0.0.1:${process.env.LEASH_RELAY_PORT || 8787}`, `localhost:${process.env.LEASH_RELAY_PORT || 8787}`, `[::1]:${process.env.LEASH_RELAY_PORT || 8787}`]);
const FLEET_FILE = process.env.LEASH_FLEET_FILE || path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'deployments', 'sepolia-fleet.json');

// An error the caller may read. Anything else (RPC, viem, a raw tx) stays in this process's log.
class Refusal extends Error {}
const refuse = (m) => { throw new Refusal(m); };

function knownAccounts() {
  const out = new Set(Object.values(DEPLOY.leashAccounts || {}).map((a) => a?.account).filter(Boolean).map((a) => getAddress(a)));
  try {
    for (const a of Object.values(JSON.parse(fs.readFileSync(FLEET_FILE, 'utf8')).agents || {})) if (a?.account) out.add(getAddress(a.account));
  } catch { /* no fleet file yet: the deployment's accounts alone */ }
  return out;
}

let queue = Promise.resolve();
const serial = (f) => { const run = queue.then(f, f); queue = run.catch(() => {}); return run; };
const ownerAbi = parseAbi(['function owner() view returns (address)']);
const broadcaster = accountFromKeyFile(keyFile('broadcaster'));
const pending = new Map(); // key -> { account, signer, unsigned, typedData, at }
const TTL_MS = 10 * 60_000;

const log = (...a) => console.log(new Date().toISOString(), '[owner-relay]', ...a);
const revive = (_k, v) => (typeof v === 'string' && v.length <= 80 && /^\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v);
const toWire = (_k, v) => (typeof v === 'bigint' ? `${v}n` : v);

async function readPending(account, id, action) {
  const [, status, expiresAt, reqAccount] = await publicClient.readContract({ address: POLICY, abi: policyAbi, functionName: 'requestOf', args: [id] });
  if (getAddress(reqAccount) !== account) refuse(`request ${id} belongs to ${reqAccount}, not ${account}`);
  if (Number(status) !== 1) refuse(`request ${id} is not pending (status ${status})`);
  if (action === 'approve' && (await publicClient.getBlock()).timestamp >= expiresAt) refuse(`request ${id} expired`);
}

async function prepare({ account, action, id } = {}) {
  if (typeof action !== 'string' || !Object.hasOwn(ACTIONS, action)) refuse('action must be approve or cancel');
  const fn = ACTIONS[action];
  try { account = getAddress(account); id = BigInt(id); } catch { refuse('account must be an address and id a number'); }
  if (id < 0n || id >= 2n ** 64n) refuse('id out of range');
  if (!knownAccounts().has(account)) refuse(`${account} is not one of this team's governed accounts`);
  if (pending.size >= MAX_PENDING) refuse('too many prepared calls waiting; try again in a minute');
  await readPending(account, id, action);
  const signer = await publicClient.readContract({ address: account, abi: ownerAbi, functionName: 'owner' });
  const reader = new GuardController(publicClient, undefined, account, chain);
  const metaTxParams = await reader.createMetaTxParams(
    account, GCS.REQUEST_AND_APPROVE_EXECUTION_SELECTOR, TxAction.SIGN_META_REQUEST_AND_APPROVE, 3600n, 0n, signer,
  );
  const name = fn.sig.slice(0, fn.sig.indexOf('('));
  const data = encodeFunctionData({ abi: policyAbi, functionName: name, args: [id] });
  const unsigned = await reader.generateUnsignedMetaTransactionForNew(
    signer, POLICY, 0n, 0n, fn.opType, fn.selector, `0x${data.slice(10)}`, metaTxParams,
  );
  const typedData = await new MetaTransactionSigner(publicClient, undefined, account, chain).buildTypedData(unsigned);
  const key = randomUUID();
  pending.set(key, { account, signer, unsigned, typedData, action, id, at: Date.now() });
  log('prepared', action, `#${id}`, 'on', account, 'for owner', signer);
  return { key, signer, typedData: JSON.parse(JSON.stringify(typedData, bigintJson)) };
}

async function submit({ key, signature } = {}) {
  const p = typeof key === 'string' ? pending.get(key) : undefined;
  if (!p) refuse('unknown or used key; prepare again');
  pending.delete(key);
  if (Date.now() - p.at > TTL_MS) refuse('prepared call is stale; prepare again');
  if (typeof signature !== 'string' || !/^0x[0-9a-fA-F]{130}$/.test(signature)) refuse('signature must be 65 bytes of hex');
  let recovered;
  try { recovered = await recoverTypedDataAddress({ ...p.typedData, signature }); } catch { refuse('signature does not recover'); }
  if (getAddress(recovered) !== getAddress(p.signer)) refuse(`signature is from ${recovered}, not the owner ${p.signer}`);
  return serial(() => send(p, signature));
}

async function send(p, signature) {
  await readPending(p.account, p.id, p.action);
  const guard = new GuardController(publicClient, walletFor(broadcaster), p.account, chain);
  const nonceBefore = await guard.getSignerNonce(p.signer);
  if (nonceBefore !== BigInt(p.unsigned.params.nonce)) refuse('the owner signed another call since this one was prepared; prepare again');
  const metaTx = { ...p.unsigned, signature };
  let gas;
  try {
    gas = (await publicClient.estimateContractGas({ address: p.account, abi: guard.abi, functionName: 'requestAndApproveExecution', args: [metaTx], account: broadcaster.address })) * 125n / 100n;
  } catch (e) { log('estimate failed', e.shortMessage || e.message); refuse('the governed call would revert; nothing was sent'); }
  if (gas > RELAY_GAS) refuse('the governed call needs more gas than this relay will spend');
  const res = await guard.requestAndApproveExecution(metaTx, { from: broadcaster.address, gas });
  log('submitted', p.action, `#${p.id}`, res.hash);
  const receipt = await waitForTransactionAndAssertInner(publicClient, res.hash);
  const outcomes = readInnerOutcomes(receipt);
  if (!outcomes.some((o) => o.statusName === 'COMPLETED')) {
    log('inner call failed', res.hash, JSON.stringify(outcomes, bigintJson));
    refuse(`the governed call ${res.hash} landed but its inner call failed; nothing moved`);
  }
  await until(async () => (await guard.getSignerNonce(p.signer)) > nonceBefore, 'owner nonce to move');
  log('completed', p.action, `#${p.id}`, res.hash);
  return { hash: res.hash, outcomes: JSON.parse(JSON.stringify(outcomes, bigintJson)) };
}

async function health() {
  return { ok: true, chainId: chain.id, policy: POLICY };
}

const routes = { 'POST /prepare': prepare, 'POST /submit': submit, 'GET /health': health };

const server = http.createServer(async (req, res) => {
  const reply = (code, body) => {
    if (res.headersSent) return;
    res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body, toWire));
  };
  req.on('error', () => {});
  try {
    // A loopback Host only, so a rebound DNS name cannot reach the relay through the owner's browser.
    if (!HOSTS.has(String(req.headers.host || '').toLowerCase())) return reply(421, { error: 'wrong host' });
    // A browser request must come from an allowed origin; a request with no Origin is not from a web page.
    const origin = req.headers.origin;
    if (origin !== undefined && !ORIGINS.has(origin)) return reply(403, { error: 'origin not allowed' });
    if (origin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'content-type');
      res.setHeader('Access-Control-Allow-Private-Network', 'true'); // the allowed console page calling the owner's loopback relay
    }
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    const route = routes[`${req.method} ${new URL(req.url, 'http://x').pathname}`];
    if (!route) return reply(404, { error: 'not found' });
    let body = {};
    if (req.method === 'POST') {
      // application/json forces a browser preflight, so a cross-site form or text/plain post cannot reach a route.
      if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) return reply(415, { error: 'content-type must be application/json' });
      let raw = '';
      for await (const c of req) { raw += c; if (raw.length > 64 * 1024) return reply(413, { error: 'too large' }); }
      body = raw ? JSON.parse(raw, revive) : {};
      if (!body || typeof body !== 'object' || Array.isArray(body)) return reply(400, { error: 'body must be a JSON object' });
    }
    reply(200, await route(body));
  } catch (e) {
    log('error', e.shortMessage || e.message);
    reply(400, { error: e instanceof Refusal ? e.message : e instanceof SyntaxError ? 'body is not JSON' : 'the relay could not complete that; see its log' });
  }
});
setInterval(() => { for (const [k, v] of pending) if (Date.now() - v.at > TTL_MS) pending.delete(k); }, 60_000).unref();
server.listen(PORT, HOST, () => log(`listening on http://${HOST}:${PORT}, broadcaster ${broadcaster.address}, policy ${POLICY}, origins ${[...ORIGINS].join(' ')}, ${knownAccounts().size} accounts`));
