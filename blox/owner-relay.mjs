// The owner miniapp's relay: the owner's injected wallet signs a Bloxchain meta-transaction (EIP-712,
// eth_signTypedData_v4) for LeashPolicy.approve(id) or cancel(id); this relay builds the unsigned meta-transaction and,
// once signed, submits it from the broadcaster key, which pays the gas. The relay never holds the owner key: it only
// checks that the signature recovers to the account's owner() before it spends the broadcaster's gas.
//
//   node owner-relay.mjs            listens on 127.0.0.1:8787 (LEASH_RELAY_PORT)
//   POST /prepare {account, action: 'approve'|'cancel', id}  -> {key, signer, typedData}
//   POST /submit  {key, signature}                            -> {hash, outcomes}
//   GET  /health                                              -> {broadcaster, balanceWei, chainId, policy}
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { encodeFunctionData, getAddress, parseAbi, recoverTypedDataAddress } from 'viem';
import { GuardController, MetaTransactionSigner, TxAction, GUARD_CONTROLLER_FUNCTION_SELECTORS as GCS } from '@bloxchain/sdk';
import { keyFile } from './keys.mjs';
import {
  chain, publicClient, POLICY, policyAbi, FN, OUTER_GAS, accountFromKeyFile, walletFor, bigintJson, until,
} from './common.mjs';
import { waitForTransactionAndAssertInner, readInnerOutcomes } from '@bloxchain/sdk';

const PORT = Number(process.env.LEASH_RELAY_PORT || 8787);
const HOST = process.env.LEASH_RELAY_HOST || '127.0.0.1';
const ACTIONS = { approve: FN.approveRequest, cancel: FN.cancel };
const ownerAbi = parseAbi(['function owner() view returns (address)']);
const broadcaster = accountFromKeyFile(keyFile('broadcaster'));
const pending = new Map(); // key -> { account, signer, unsigned, typedData, at }
const TTL_MS = 10 * 60_000;

const log = (...a) => console.log(new Date().toISOString(), '[owner-relay]', ...a);
const revive = (_k, v) => (typeof v === 'string' && /^\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v);
const toWire = (_k, v) => (typeof v === 'bigint' ? `${v}n` : v);

async function prepare({ account, action, id }) {
  const fn = ACTIONS[action];
  if (!fn) throw new Error(`action must be approve or cancel, not ${action}`);
  account = getAddress(account);
  id = BigInt(id);
  const req = await publicClient.readContract({ address: POLICY, abi: policyAbi, functionName: 'requestOf', args: [id] });
  const [, status, expiresAt, reqAccount] = req;
  if (getAddress(reqAccount) !== account) throw new Error(`request ${id} belongs to ${reqAccount}, not ${account}`);
  if (Number(status) !== 1) throw new Error(`request ${id} is not pending (status ${status})`);
  if (action === 'approve' && BigInt(Math.floor(Date.now() / 1000)) >= expiresAt) throw new Error(`request ${id} expired`);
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

async function submit({ key, signature }) {
  const p = pending.get(key);
  if (!p) throw new Error('unknown or used key; prepare again');
  pending.delete(key);
  if (Date.now() - p.at > TTL_MS) throw new Error('prepared call is stale; prepare again');
  const recovered = await recoverTypedDataAddress({ ...p.typedData, signature });
  if (getAddress(recovered) !== getAddress(p.signer)) throw new Error(`signature is from ${recovered}, not the owner ${p.signer}`);
  const guard = new GuardController(publicClient, walletFor(broadcaster), p.account, chain);
  const nonceBefore = await guard.getSignerNonce(p.signer);
  const res = await guard.requestAndApproveExecution({ ...p.unsigned, signature }, { from: broadcaster.address, gas: OUTER_GAS });
  log('submitted', p.action, `#${p.id}`, res.hash);
  const receipt = await waitForTransactionAndAssertInner(publicClient, res.hash);
  const outcomes = readInnerOutcomes(receipt);
  if (!outcomes.some((o) => o.statusName === 'COMPLETED')) {
    throw new Error(`governed call ${res.hash} has no COMPLETED inner record: ${JSON.stringify(outcomes, bigintJson)}`);
  }
  await until(async () => (await guard.getSignerNonce(p.signer)) > nonceBefore, 'owner nonce to move');
  log('completed', p.action, `#${p.id}`, res.hash);
  return { hash: res.hash, outcomes: JSON.parse(JSON.stringify(outcomes, bigintJson)) };
}

async function health() {
  return {
    broadcaster: broadcaster.address,
    balanceWei: String(await publicClient.getBalance({ address: broadcaster.address })),
    chainId: chain.id,
    policy: POLICY,
  };
}

const routes = { 'POST /prepare': prepare, 'POST /submit': submit, 'GET /health': health };

const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', process.env.LEASH_RELAY_ORIGIN || '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'content-type');
  res.setHeader('Access-Control-Allow-Private-Network', 'true'); // an https page calling the owner's localhost relay
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  const route = routes[`${req.method} ${new URL(req.url, 'http://x').pathname}`];
  const reply = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body, toWire)); };
  if (!route) return reply(404, { error: 'not found' });
  let raw = '';
  for await (const c of req) { raw += c; if (raw.length > 1e6) return reply(413, { error: 'too large' }); }
  try {
    reply(200, await route(raw ? JSON.parse(raw, revive) : {}));
  } catch (e) {
    log('error', e.shortMessage || e.message);
    reply(400, { error: e.shortMessage || e.message });
  }
});
setInterval(() => { for (const [k, v] of pending) if (Date.now() - v.at > TTL_MS) pending.delete(k); }, 60_000).unref();
server.listen(PORT, HOST, () => log(`listening on http://${HOST}:${PORT}, broadcaster ${broadcaster.address}, policy ${POLICY}`));
