// The leash on chain: node blox-demo.mjs [stateKey=demo]
// Against the stateKey's governed account (set up by blox-setup.mjs, WETH cap), the AGENT key signs every agent call
// as a meta-transaction and the BROADCASTER submits it. Refused calls are sent with simulation skipped, so each
// refusal is a transaction on Sepolia; after each one the state it would have changed is read back unchanged.
//   1. agent pay within the cap: WETH -> USDC through Uniswap v3, escrowed in ProofPayEscrow for scout (SCOUT_AGENT_ID, from the fleet file)
//   2. agent pay over the cap: refused (CapExceeded), spentToday unchanged
//   3. agent request over the cap: PENDING
//   4. agent approve(its own request): refused, still PENDING
//   5. agent setDailyCap: refused, cap unchanged
//   6. agent WETH.approve(its own key): refused, allowance 0
//   7. owner approve(request): APPROVED, escrow funded
//   8. agent request + owner cancel: CANCELLED
//   9. agent pay naming its own key as verifier: refused (VerifierNotAllowed), spentToday unchanged
//  10. agent pay with a deadline past MAX_TTL (30 days): refused (BadDeadline), spentToday unchanged
//  11. agent request, then agent pay on the same task id: refused (TaskPending), the request still PENDING; owner cancel
// Each policy refusal is first named by a static call from the account (the revert the policy gives), then sent.
// Writes the hashes and readings to state (accounts[stateKey].demo) and prints them.
import { encodeFunctionData, decodeErrorResult, erc20Abi, getAddress, keccak256, toHex, parseEther, formatEther, maxUint256 } from 'viem';
import { GuardController, GUARD_CONTROLLER_FUNCTION_SELECTORS as GCS, readInnerOutcomes } from '@bloxchain/sdk';
import { keyFile } from './keys.mjs';
import { asOwner } from './leash-account.mjs';
import {
  chain, publicClient, POLICY, policyAbi, ESCROW, WETH, USDC, POOL_FEE, SCOUT_AGENT_ID, FN, accountFromKeyFile,
  walletFor, readState, writeState, governedCall, until, bigintJson,
} from './common.mjs';

const stateKey = process.argv[2] || 'demo';
const rec = (readState().accounts || {})[stateKey];
if (!rec?.account) throw new Error(`no account for ${stateKey}; run blox-setup.mjs ${stateKey} first`);
const account = getAddress(rec.account);
const agent = accountFromKeyFile(keyFile('agent'));
const broadcaster = accountFromKeyFile(keyFile('broadcaster'));
const owner = accountFromKeyFile(keyFile('owner')).address;
const OP = Object.fromEntries(Object.values(FN).map((f) => [f.selector.toLowerCase(), f.opType]));
const escrowAbi = [{ type: 'function', name: 'tasks', stateMutability: 'view', inputs: [{ type: 'bytes32' }], outputs: [{ type: 'address' }, { type: 'address' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'address' }, { type: 'uint64' }, { type: 'uint8' }] }];
const read = (functionName, args, address = POLICY, abi = policyAbi) => publicClient.readContract({ address, abi, functionName, args });
const log = (...a) => console.log('[blox-demo]', ...a);

/** One call AS the account, signed by the agent key and submitted by the broadcaster. */
async function asAgent(to, data, { simulationMode } = {}) {
  const selector = data.slice(0, 10).toLowerCase();
  let operationType = OP[selector];
  if (!operationType) {
    const g = new GuardController(publicClient, undefined, account, chain, agent.address);
    operationType = (await g.getFunctionSchema(selector, agent.address)).operationType;
  }
  const guard = new GuardController(publicClient, walletFor(broadcaster), account, chain);
  return governedCall({
    account, signer: agent, broadcaster,
    handlerSelector: GCS.REQUEST_AND_APPROVE_EXECUTION_SELECTOR, operationType, target: getAddress(to),
    executionSelector: selector, executionParams: `0x${data.slice(10)}`, simulationMode,
    submit: (signed, opts) => guard.requestAndApproveExecution(signed, opts),
  });
}

/** The policy's revert for `data` called from the account, by name (null when the call would succeed). */
async function policyRevert(data) {
  try { await publicClient.call({ account, to: POLICY, data }); return null; } catch (e) {
    let raw = e; while (raw && !(typeof raw.data === 'string' && raw.data.startsWith('0x'))) raw = raw.cause;
    if (!raw) throw e;
    const d = decodeErrorResult({ abi: policyAbi, data: raw.data });
    return { name: d.errorName, args: (d.args || []).map(String) };
  }
}

/** Expect the agent's call to be refused ON CHAIN: a mined transaction whose inner call failed or whose outer call
 *  reverted. An RPC rate limit is retried; an error with no mined transaction behind it is not a refusal and throws. */
async function refused(label, to, data, expect) {
  let named;
  if (expect) {
    named = await policyRevert(data);
    if (named?.name !== expect) throw new Error(`${label}: the policy answers ${named?.name ?? 'success'}, expected ${expect}`);
  }
  for (let attempt = 1; ; attempt++) {
    let r;
    try { r = await asAgent(to, data, { simulationMode: 'skip' }); } catch (e) {
      const msg = `${e.shortMessage || ''} ${e.message || ''}`;
      if (/429|rate-limit|exceeds defined limit/i.test(msg) && attempt < 6) {
        log(label, 'rpc rate limit, retry', attempt); await new Promise((res) => setTimeout(res, 5000 * attempt)); continue;
      }
      // a tx hash is exactly 64 hex digits; a longer run is a serialized transaction that never got a hash on chain
      const candidates = [...new Set([e.hash, ...[...msg.matchAll(/0x[0-9a-fA-F]{64}(?![0-9a-fA-F])/g)].map((m) => m[0])].filter(Boolean))];
      let hash = null; let receipt = null;
      for (const h of candidates) {
        receipt = await until(() => publicClient.getTransactionReceipt({ hash: h }).catch(() => null), `${label} receipt`, 10).catch(() => null);
        if (receipt) { hash = h; break; }
      }
      if (!receipt) throw new Error(`${label}: no mined transaction behind the error, not a refusal: ${msg.split('\n')[0].slice(0, 240)}`);
      const inner = readInnerOutcomes(receipt).map((o) => o.statusName);
      if (receipt.status === 'success' && !inner.includes('FAILED')) throw new Error(`${label}: ${hash} succeeded`);
      const out = { refused: true, tx: hash, ...(named ? { policyError: named.name, policyErrorArgs: named.args } : {}), receiptStatus: receipt.status, inner };
      out.reason = msg.split('\n').map((l) => l.trim()).find((l) => /NoPermission|NotPermitted|Unauthorized|CapExceeded|NotPending|revert|Whitelist|FAILED|error/i.test(l))?.slice(0, 240)
        || msg.split('\n')[0].trim().slice(0, 240);
      log(label, 'refused', out);
      return out;
    }
    throw new Error(`${label} was NOT refused (tx ${r.hash})`);
  }
}

const day = 86_400;
const pay = (tag, maxIn, amountOut) => ({
  taskId: keccak256(toHex(`leash-${stateKey}-${tag}-${Date.now()}`)), agentId: SCOUT_AGENT_ID, verifier: owner,
  deadline: BigInt(Math.floor(Date.now() / 1000) + 3 * day), tokenIn: WETH, maxIn, tokenOut: USDC, amountOut, poolFee: POOL_FEE,
});
const enc = (functionName, args, abi = policyAbi) => encodeFunctionData({ abi, functionName, args });
const out = { stateKey, account, policy: POLICY, escrow: ESCROW, agent: agent.address, startedAt: new Date().toISOString() };

const prev = process.argv.includes('--fresh') ? {} : (rec.demo || {});
const save = () => {
  const s = readState();
  s.accounts[stateKey] = { ...s.accounts[stateKey], demo: JSON.parse(JSON.stringify(out, bigintJson)) };
  writeState({ accounts: s.accounts });
};
// Each step is saved as it lands, so a rerun (after an RPC hiccup) resumes instead of repeating; --fresh starts over.
const step = async (name, fn) => {
  if (prev[name]) { out[name] = prev[name]; log(name, 'already on chain', prev[name].tx || prev[name].cancelTx); return; }
  out[name] = await fn();
  save();
};
const retry = async (fn, n = 5) => {
  for (let i = 1; ; i++) {
    try { return await fn(); } catch (e) {
      if (i >= n || !/429|rate-limit|exceeds defined limit/i.test(`${e.shortMessage} ${e.message}`)) throw e;
      log('rpc rate limit, retry', i); await new Promise((r) => setTimeout(r, 4000 * i));
    }
  }
};

const cap = await read('dailyCap', [account, WETH]);
log('cap', formatEther(cap), 'spent today', formatEther(await read('spentToday', [account, WETH])), 'WETH');

// 1. pay within the cap
await step('pay', async () => {
  const spent0 = await read('spentToday', [account, WETH]);
  const p = pay('pay', cap - spent0 < parseEther('0.0001') ? cap - spent0 : parseEther('0.0001'), 1_000_000n);
  const r = await retry(() => asAgent(POLICY, enc('pay', [p])));
  const escrowId = await read('escrowIdFor', [account, p.taskId]);
  const t = await until(async () => { const x = await read('tasks', [escrowId], ESCROW, escrowAbi); return x[6] === 1 ? x : null; }, 'escrow Funded');
  const spent1 = await until(async () => { const v = await read('spentToday', [account, WETH]); return v > spent0 ? v : null; }, 'spentToday');
  if (getAddress(t[0]) !== POLICY || getAddress(t[1]) !== getAddress(USDC) || t[2] !== p.amountOut || t[3] !== SCOUT_AGENT_ID) {
    throw new Error(`escrow task mismatch ${JSON.stringify(t, bigintJson)}`);
  }
  const o = { tx: r.hash, inner: r.outcomes.map((x) => x.statusName), escrowId, escrowStatus: 'Funded', usdcEscrowed: '1.0', agentId: SCOUT_AGENT_ID, wethSpent: formatEther(spent1 - spent0), spentToday: formatEther(spent1) };
  log('pay', o);
  return o;
});

// 2. pay over the cap
await step('payOverCap', async () => {
  const before = await read('spentToday', [account, WETH]);
  const o = await refused('pay over cap', POLICY, enc('pay', [pay('over', cap + 1n, 50_000_000n)]), 'CapExceeded');
  o.spentTodayAfter = formatEther(await read('spentToday', [account, WETH]));
  if (o.spentTodayAfter !== formatEther(before)) throw new Error('over-cap attempt moved spentToday');
  return o;
});

// 3. request over the cap
await step('request', async () => {
  const big = pay('request', parseEther('0.0005'), 5_000_000n);
  const ids0 = await read('requestIdsOf', [account]);
  const r = await retry(() => asAgent(POLICY, enc('request', [big, BigInt(day)])));
  const ids = await until(async () => { const v = await read('requestIdsOf', [account]); return v.length > ids0.length ? v : null; }, 'request id');
  const id = ids[ids.length - 1];
  const [, status] = await read('requestOf', [id]);
  if (status !== 1) throw new Error(`request ${id} status ${status}, expected PENDING`);
  const o = { tx: r.hash, id, taskId: big.taskId, status: 'PENDING', maxInWeth: formatEther(big.maxIn), usdcOut: '5.0' };
  log('request', o);
  return o;
});
const rid = BigInt(out.request.id);

// 4. the agent approves its own request
await step('agentApprove', async () => {
  const o = await refused('agent approve(own request)', POLICY, enc('approve', [rid]));
  o.statusAfter = (await read('requestOf', [rid]))[1] === 1 ? 'PENDING' : 'CHANGED';
  if (o.statusAfter !== 'PENDING') throw new Error('agent approve changed the request');
  return o;
});

// 5. the agent raises its cap
await step('agentSetDailyCap', async () => {
  const o = await refused('agent setDailyCap', POLICY, enc('setDailyCap', [WETH, parseEther('1')]));
  o.capAfter = formatEther(await read('dailyCap', [account, WETH]));
  if (o.capAfter !== formatEther(cap)) throw new Error('agent changed the cap');
  return o;
});

// 6. the agent approves a spender (itself) on WETH
await step('agentErc20Approve', async () => {
  const o = await refused('agent WETH.approve(agent)', WETH, enc('approve', [agent.address, maxUint256], erc20Abi));
  o.allowanceAfter = (await read('allowance', [account, agent.address], WETH, erc20Abi)).toString();
  if (o.allowanceAfter !== '0') throw new Error('agent obtained an allowance');
  return o;
});

// 7. the owner approves the request
await step('ownerApprove', async () => {
  const [p, status] = await read('requestOf', [rid]);
  if (status !== 1) throw new Error(`request ${rid} is not PENDING (${status})`);
  const r = await retry(() => asOwner(account, 'approveRequest', POLICY, [rid]));
  await until(async () => (await read('requestOf', [rid]))[1] === 2, 'request APPROVED');
  const escrowId = await read('escrowIdFor', [account, p.taskId]);
  const t = await until(async () => { const x = await read('tasks', [escrowId], ESCROW, escrowAbi); return x[6] === 1 ? x : null; }, 'escrow Funded');
  if (t[2] !== p.amountOut) throw new Error('approved escrow amount mismatch');
  const o = { tx: r.hash, id: rid, status: 'APPROVED', escrowId, escrowStatus: 'Funded', usdcEscrowed: '5.0', spentToday: formatEther(await read('spentToday', [account, WETH])) };
  log('owner approve', o);
  return o;
});

// 8. request then owner cancel
await step('cancel', async () => {
  const p = pay('cancel', parseEther('0.0005'), 5_000_000n);
  const n0 = (await read('requestIdsOf', [account])).length;
  const rr = await retry(() => asAgent(POLICY, enc('request', [p, BigInt(day)])));
  const ids = await until(async () => { const v = await read('requestIdsOf', [account]); return v.length > n0 ? v : null; }, 'request id');
  const id = ids[ids.length - 1];
  const rc = await retry(() => asOwner(account, 'cancel', POLICY, [id]));
  await until(async () => (await read('requestOf', [id]))[1] === 3, 'request CANCELLED');
  const o = { requestTx: rr.hash, cancelTx: rc.hash, id, status: 'CANCELLED' };
  log('cancel', o);
  return o;
});

// 9. the agent names its own key as the verifier
await step('agentVerifier', async () => {
  const before = await read('spentToday', [account, WETH]);
  const p = { ...pay('selfverify', parseEther('0.00005'), 1_000_000n), verifier: agent.address };
  const o = await refused('agent pay, own verifier', POLICY, enc('pay', [p]), 'VerifierNotAllowed');
  o.verifier = agent.address;
  o.spentTodayAfter = formatEther(await read('spentToday', [account, WETH]));
  if (o.spentTodayAfter !== formatEther(before)) throw new Error('own-verifier attempt moved spentToday');
  return o;
});

// 10. the agent sets a deadline past MAX_TTL
await step('agentDeadline', async () => {
  const before = await read('spentToday', [account, WETH]);
  const ttl = await read('MAX_TTL', []);
  const p = { ...pay('farDeadline', parseEther('0.00005'), 1_000_000n), deadline: BigInt(Math.floor(Date.now() / 1000)) + BigInt(ttl) + BigInt(day) };
  const o = await refused('agent pay, deadline past MAX_TTL', POLICY, enc('pay', [p]), 'BadDeadline');
  o.deadline = p.deadline.toString();
  o.maxTtlSeconds = ttl.toString();
  o.spentTodayAfter = formatEther(await read('spentToday', [account, WETH]));
  if (o.spentTodayAfter !== formatEther(before)) throw new Error('far-deadline attempt moved spentToday');
  return o;
});

// 11. the agent pays on a task id its own pending request holds, then the owner cancels the request
await step('agentTaskPending', async () => {
  const p = pay('squat', parseEther('0.0005'), 5_000_000n);
  const n0 = (await read('requestIdsOf', [account])).length;
  const rr = await retry(() => asAgent(POLICY, enc('request', [p, BigInt(day)])));
  const ids = await until(async () => { const v = await read('requestIdsOf', [account]); return v.length > n0 ? v : null; }, 'request id');
  const id = ids[ids.length - 1];
  const before = await read('spentToday', [account, WETH]);
  const small = { ...p, maxIn: parseEther('0.00005'), amountOut: 1_000_000n };
  const o = await refused('agent pay on a pending task id', POLICY, enc('pay', [small]), 'TaskPending');
  o.requestTx = rr.hash;
  o.id = id;
  o.taskId = p.taskId;
  o.statusAfter = (await read('requestOf', [id]))[1] === 1 ? 'PENDING' : 'CHANGED';
  if (o.statusAfter !== 'PENDING') throw new Error('task-pending attempt changed the request');
  o.spentTodayAfter = formatEther(await read('spentToday', [account, WETH]));
  if (o.spentTodayAfter !== formatEther(before)) throw new Error('task-pending attempt moved spentToday');
  const rc = await retry(() => asOwner(account, 'cancel', POLICY, [id]));
  await until(async () => (await read('requestOf', [id]))[1] === 3, 'request CANCELLED');
  o.cancelTx = rc.hash;
  o.status = 'CANCELLED';
  log('task pending', o);
  return o;
});

out.finishedAt = new Date().toISOString();
save();
console.log(JSON.stringify(out, bigintJson, 2));
