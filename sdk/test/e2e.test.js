// End-to-end against a local anvil fork of Celo mainnet: the real ERC-8004 registries and Circle's USDC.
// Exercises the SDK, the handoff adapter and the MCP server over stdio. Needs `anvil` (Foundry) on PATH.
//   npm test            (skips unless PROOFPAY_E2E=1)
//   PROOFPAY_E2E=1 npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createPublicClient, createTestClient, createWalletClient, http, parseUnits, publicActions } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { celo } from 'viem/chains';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ProofPay, NETWORKS, taskIdFor, escrowIdOf, resultHashOf, proofPayAbi, proofPayBytecode, HandoffVerifier, handoffTaskRef, handoffResultHash } from '../src/index.js';

const RUN = process.env.PROOFPAY_E2E === '1';
const PORT = 20000 + Math.floor(Math.random() * 20000); // a fresh port per run: a previous run's anvil may still be exiting
const EXTERNAL = process.env.PROOFPAY_E2E_RPC; // an anvil you started yourself (forked from Celo mainnet)
const RPC = EXTERNAL || `http://127.0.0.1:${PORT}`;
const FORK = process.env.CELO_RPC || 'https://forno.celo.org';
// A pinned block lets anvil cache the forked state on disk, so reruns stop depending on the public RPC.
const FORK_BLOCK = process.env.CELO_FORK_BLOCK || '84526336';
// Fresh keys every run: anvil's well-known dev accounts carry EIP-7702 delegations on Celo mainnet, so a fork
// sees them as contracts (the identity registry's safe mint then refuses them).
const keys = [0, 1, 2, 3].map(() => generatePrivateKey());
const keyOf = (i) => keys[i];
const [requester, worker, verifier, relayer] = keys.map((k) => privateKeyToAccount(k));
const USDC = NETWORKS.celo.tokens.USDC.address;
const usdcAbi = [
  { type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'masterMinter', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'configureMinter', stateMutability: 'nonpayable', inputs: [{ type: 'address' }, { type: 'uint256' }], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'mint', stateMutability: 'nonpayable', inputs: [{ type: 'address' }, { type: 'uint256' }], outputs: [{ type: 'bool' }] },
];

let anvil, pub, escrow, agentId;
const transport = http(RPC);
const client = (account) => new ProofPay({ network: 'celo', escrow, rpcUrl: RPC, account });
const bal = (a) => pub.readContract({ address: USDC, abi: usdcAbi, functionName: 'balanceOf', args: [a] });
const soon = () => BigInt(Math.floor(Date.now() / 1000) + 86400 * 3);

before(async () => {
  if (!RUN) return;
  if (!EXTERNAL) anvil = spawn('anvil', ['--fork-url', FORK, '--fork-block-number', FORK_BLOCK, '--retries', '10', '--fork-retry-backoff', '1000', '--port', String(PORT), '--block-base-fee-per-gas', '1', '--silent'], { stdio: ['ignore', 'ignore', 'pipe'] });
  let anvilErr = '', anvilExit = null;
  anvil?.stderr.on('data', (d) => { anvilErr += d; });
  anvil?.on('exit', (code) => { anvilExit = code; });
  pub = createPublicClient({ chain: celo, transport });
  // Wait for the fork to answer: first contact with the public RPC can take well over 20 s.
  const ready = Date.now() + 180_000;
  for (;;) {
    try { await pub.getChainId(); break; } catch {}
    if (anvilExit !== null) throw new Error(`anvil exited ${anvilExit}: ${anvilErr.slice(-500)}`);
    if (Date.now() > ready) throw new Error(`anvil not ready on ${RPC} after 180 s: ${anvilErr.slice(-500)}`);
    await new Promise((r) => setTimeout(r, 250));
  }
  // Mint test USDC to the requester through USDC's own minter role, impersonating its masterMinter on the fork.
  const testc = createTestClient({ chain: celo, mode: 'anvil', transport }).extend(publicActions);
  for (const a of [requester, worker, verifier, relayer]) await testc.setBalance({ address: a.address, value: 10n ** 20n });
  const mm = await pub.readContract({ address: USDC, abi: usdcAbi, functionName: 'masterMinter' });
  await testc.setBalance({ address: mm, value: 10n ** 20n });
  await testc.impersonateAccount({ address: mm });
  const mmw = createWalletClient({ chain: celo, transport, account: mm });
  await pub.waitForTransactionReceipt({ timeout: 120_000, hash: await mmw.writeContract({ address: USDC, abi: usdcAbi, functionName: 'configureMinter', args: [mm, parseUnits('1000', 6)] }) });
  await pub.waitForTransactionReceipt({ timeout: 120_000, hash: await mmw.writeContract({ address: USDC, abi: usdcAbi, functionName: 'mint', args: [requester.address, parseUnits('100', 6)] }) });
  await pub.waitForTransactionReceipt({ timeout: 120_000, hash: await mmw.writeContract({ address: USDC, abi: usdcAbi, functionName: 'mint', args: [relayer.address, parseUnits('10', 6)] }) });
  await testc.stopImpersonatingAccount({ address: mm });
  // Deploy the escrow from the relayer account.
  const w = createWalletClient({ chain: celo, transport, account: relayer });
  const hash = await w.deployContract({ abi: proofPayAbi, bytecode: proofPayBytecode, args: [NETWORKS.celo.identity, NETWORKS.celo.reputation, 300_000n] });
  escrow = (await pub.waitForTransactionReceipt({ hash, timeout: 120_000 })).contractAddress;
  // The worker registers its ERC-8004 identity through the SDK.
  ({ agentId } = await client(worker).registerAgent('https://example.invalid/worker.json'));
}, { timeout: 600_000 });

after(() => anvil?.kill('SIGKILL'));

test('an agent cannot fund its own task or name itself verifier', { skip: !RUN }, async () => {
  await assert.rejects(client(requester).fund({ taskId: taskIdFor('self:1'), amount: 1n, agentId, verifier: worker.address, deadline: soon() }), /SelfDealing/);
});

test('register, fund, verifier-signed release pays the worker and writes reputation', { skip: !RUN }, async () => {
  assert.equal((await client(worker).payeeOf(agentId)).toLowerCase(), worker.address.toLowerCase());
  const taskId = taskIdFor('demo:1');
  const w0 = await bal(worker.address);
  const { escrowId } = await client(requester).fund({ taskId, amount: parseUnits('5', 6), agentId, verifier: verifier.address, deadline: soon() });
  assert.equal(escrowId, escrowIdOf(requester.address, taskId));
  assert.equal((await client(requester).getTask({ taskId })).status, 'Funded');
  await assert.rejects(client(verifier).signRelease({ taskId, resultHash: resultHashOf('x'), score: 1 }), /requester/, 'a verifier never guesses whose escrow');

  const resultHash = resultHashOf({ answer: 42 });
  const signature = await client(verifier).signRelease({ taskId, requester: requester.address, resultHash, score: 90 });
  const r = await client(relayer).release({ escrowId, resultHash, score: 90, signature });
  assert.equal(r.feedbackRecorded, true);
  assert.equal(await bal(worker.address) - w0, parseUnits('5', 6));
  const rep = await client().reputation(agentId);
  assert.equal(rep.count, 1n);
  assert.equal(rep.average, 90);
});

test('gasless EIP-3009 funding: requester signs, relayer submits; a redirected authorization fails', { skip: !RUN }, async () => {
  const taskId = taskIdFor('demo:3009');
  const auth = await client(requester).signFundingAuthorization({ taskId, amount: parseUnits('2', 6), agentId, verifier: verifier.address, deadline: soon() });
  await assert.rejects(client(relayer).fundWithAuthorization({ ...auth, verifier: relayer.address }));
  const before = await bal(requester.address);
  const { escrowId } = await client(relayer).fundWithAuthorization(JSON.parse(JSON.stringify(auth)));
  assert.equal(before - (await bal(requester.address)), parseUnits('2', 6));
  const t = await client().getTask(escrowId);
  assert.equal(t.status, 'Funded');
  assert.equal(t.requester.toLowerCase(), requester.address.toLowerCase(), 'the escrow is the signer\'s, not the relayer\'s');
});

test('handoff adapter releases verified tasks once and refunds cancelled ones', { skip: !RUN }, async () => {
  const verified = { id: '11111111-1111-4111-8111-111111111111', status: 'verified', result: 'shipped the fix: PR #12', status_history: [{ status: 'verified', at: '2026-12-04T20:00:00.000Z' }] };
  const cancelled = { id: '22222222-2222-4222-8222-222222222222', status: 'cancelled', result: null };
  const pending = { id: '33333333-3333-4333-8333-333333333333', status: 'pending_verification', result: 'draft' };
  for (const t of [verified, cancelled, pending]) {
    await client(requester).fund({ taskId: taskIdFor(handoffTaskRef(t.id)), amount: parseUnits('1', 6), agentId, verifier: verifier.address, deadline: soon() });
  }
  const r0 = await bal(requester.address);
  const w0 = await bal(worker.address);
  // A squatter (the relayer account) funds the verified task's id too, naming itself verifier: that occupies
  // only its own escrow, which this verifier reports and leaves alone.
  await client(relayer).fund({ taskId: taskIdFor(handoffTaskRef(verified.id)), amount: 1n, agentId, verifier: relayer.address, deadline: soon() });
  const v = new HandoffVerifier({ proofpay: client(verifier), requestId: 'proj', requesters: [requester.address, relayer.address], fetchJson: async () => ({ tasks: [verified, cancelled, pending] }) });
  const first = await v.sync();
  assert.deepEqual(first.map((a) => a.action).sort(), ['reject', 'release', 'skip']);
  assert.equal(first.find((a) => a.action === 'skip').requester, relayer.address);
  assert.equal(first.find((a) => a.action === 'release').resultHash, handoffResultHash(verified));
  assert.equal(await bal(worker.address) - w0, parseUnits('1', 6));
  assert.equal(await bal(requester.address) - r0, parseUnits('1', 6));
  assert.equal((await client().getTask({ taskId: taskIdFor(handoffTaskRef(pending.id)), requester: requester.address })).status, 'Funded');
  assert.deepEqual((await v.sync()).map((a) => a.action), ['skip'], 'a second pass settles nothing again');
  assert.equal((await client().reputation(agentId)).count, 2n);
});

test('MCP server: tools list, sign and submit a release, read reputation', { skip: !RUN }, async () => {
  const taskRef = 'demo:mcp';
  await client(requester).fund({ taskId: taskIdFor(taskRef), amount: parseUnits('1', 6), agentId, verifier: verifier.address, deadline: soon() });
  const transportMcp = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../src/mcp.js', import.meta.url))],
    env: { ...process.env, PROOFPAY_NETWORK: 'celo', PROOFPAY_ESCROW: escrow, PROOFPAY_RPC_URL: RPC, PROOFPAY_PRIVATE_KEY: keyOf(2) },
  });
  const mcp = new Client({ name: 'e2e', version: '0' });
  await mcp.connect(transportMcp);
  try {
    const names = (await mcp.listTools()).tools.map((t) => t.name);
    for (const n of ['proofpay_fund', 'proofpay_sign_funding_authorization', 'proofpay_fund_with_authorization', 'proofpay_sign_release', 'proofpay_release', 'proofpay_reject', 'proofpay_refund_expired', 'proofpay_get_task', 'proofpay_reputation', 'proofpay_register_agent']) {
      assert.ok(names.includes(n), n);
    }
    const call = async (name, args) => {
      const r = await mcp.callTool({ name, arguments: args });
      assert.ok(!r.isError, r.content?.[0]?.text);
      return JSON.parse(r.content[0].text);
    };
    const info = await call('proofpay_info', {});
    assert.equal(info.signer.toLowerCase(), verifier.address.toLowerCase());
    const r0 = await mcp.callTool({ name: 'proofpay_sign_release', arguments: { task_ref: taskRef, result: 'x', score: 80 } });
    assert.ok(r0.isError, 'sign_release without the requester is refused');
    const signed = await call('proofpay_sign_release', { task_ref: taskRef, requester: requester.address, result: 'report.pdf sha256 ab12', score: 80 });
    const rel = await call('proofpay_release', { escrow_id: signed.escrowId, result_hash: signed.resultHash, score: 80, signature: signed.signature });
    assert.equal(rel.feedbackRecorded, true);
    assert.equal((await call('proofpay_get_task', { task_ref: taskRef, requester: requester.address })).status, 'Released');
    const rep = await call('proofpay_reputation', { agent_id: String(agentId) });
    assert.equal(rep.count, '3');
    // Self Agent ID's live registry on the fork: agents 1 and 2 are human-backed by different people.
    const self = await call('proofpay_self_agent', { self_agent_id: '1', other_self_agent_id: '2' });
    assert.equal(self.humanBacked, true);
    assert.equal(self.sameHuman, false);
  } finally {
    await mcp.close();
  }
});
