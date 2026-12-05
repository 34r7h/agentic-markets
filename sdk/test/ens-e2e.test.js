// End-to-end against a local anvil fork of Ethereum Sepolia, with the live ENSv2 names scout/forge.proofpay-agents.eth
// and their live ERC-8004 agents (11659, 11660), written by scripts/ens-setup.mjs. A fresh escrow, requester and verifier
// per run. Needs `anvil` (Foundry) on PATH.
//   PROOFPAY_E2E=1 npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createPublicClient, createTestClient, createWalletClient, getAddress, http, labelhash, parseAbi, parseUnits, publicActions } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { sepolia } from 'viem/chains';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  ProofPay, NETWORKS, taskIdFor, resultHashOf, proofPayAbi, proofPayBytecode, permissionedResolverAbi, dnsEncode,
  agentRegistrationKey,
} from '../src/index.js';

const RUN = process.env.PROOFPAY_E2E === '1';
const PORT = 20000 + Math.floor(Math.random() * 20000);
const RPC = `http://127.0.0.1:${PORT}`;
const FORK = process.env.SEPOLIA_RPC || NETWORKS.sepolia.rpcUrl;
const FORK_BLOCK = process.env.SEPOLIA_FORK_BLOCK || '12273870'; // after ens-setup wrote the records and ens-subnames registered the names

const PARENT_OWNER = '0xE30A19f737f97DA13745e45b94dC94b4081e6D3b'; // owner of proofpay-agents.eth and its resolver
const RESOLVER = '0x37A06f89C8278544aa6b0b9E148c90Ce676A97F2';
const SUBNAMES = '0x200E6E585fdAC0FE91b46Ee2F081867FA989ec79'; // ENSv2 UserRegistry under proofpay-agents.eth
const SCOUT = 'scout.proofpay-agents.eth';
const FORGE = 'forge.proofpay-agents.eth';
const MOCK_USDC = getAddress(NETWORKS.sepolia.tokens.MockUSDC.address);
const erc20 = parseAbi(['function mint(address,uint256)', 'function balanceOf(address) view returns (uint256)']);

const [requester, verifier, deployer] = [0, 1, 2].map(() => privateKeyToAccount(generatePrivateKey()));
const requesterKey = generatePrivateKey();
const mcpRequester = privateKeyToAccount(requesterKey);
let anvil, pub, testc, escrow;
const transport = http(RPC);
const client = (account) => new ProofPay({ network: 'sepolia', escrow, rpcUrl: RPC, account });
const bal = (a) => pub.readContract({ address: MOCK_USDC, abi: erc20, functionName: 'balanceOf', args: [a] });
const soon = () => BigInt(Math.floor(Date.now() / 1000) + 86400 * 3);

async function asOwner(functionName, args) {
  await testc.impersonateAccount({ address: PARENT_OWNER });
  const w = createWalletClient({ chain: sepolia, transport, account: PARENT_OWNER });
  const hash = await w.writeContract({ address: RESOLVER, abi: permissionedResolverAbi, functionName, args });
  await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
  await testc.stopImpersonatingAccount({ address: PARENT_OWNER });
}

before(async () => {
  if (!RUN) return;
  anvil = spawn('anvil', ['--fork-url', FORK, '--fork-block-number', FORK_BLOCK, '--retries', '10', '--fork-retry-backoff', '1000', '--port', String(PORT), '--silent'], { stdio: ['ignore', 'ignore', 'pipe'] });
  let anvilErr = '';
  let anvilExit = null;
  anvil.stderr.on('data', (d) => { anvilErr += d; });
  anvil.on('exit', (code) => { anvilExit = code; });
  pub = createPublicClient({ chain: sepolia, transport });
  const ready = Date.now() + 180_000;
  for (;;) {
    try { await pub.getChainId(); break; } catch {}
    if (anvilExit !== null) throw new Error(`anvil exited ${anvilExit}: ${anvilErr.slice(-500)}`);
    if (Date.now() > ready) throw new Error(`anvil not ready after 180 s: ${anvilErr.slice(-500)}`);
    await new Promise((r) => setTimeout(r, 250));
  }
  testc = createTestClient({ chain: sepolia, mode: 'anvil', transport }).extend(publicActions);
  for (const a of [requester, verifier, deployer, mcpRequester, { address: PARENT_OWNER }]) await testc.setBalance({ address: a.address, value: 10n ** 20n });
  const w = createWalletClient({ chain: sepolia, transport, account: deployer });
  const hash = await w.deployContract({ abi: proofPayAbi, bytecode: proofPayBytecode, args: [NETWORKS.sepolia.identity, NETWORKS.sepolia.reputation, 1_200_000n] });
  escrow = (await pub.waitForTransactionReceipt({ hash, timeout: 120_000 })).contractAddress;
  for (const a of [requester, mcpRequester]) {
    const m = createWalletClient({ chain: sepolia, transport, account: a });
    await pub.waitForTransactionReceipt({ hash: await m.writeContract({ address: MOCK_USDC, abi: erc20, functionName: 'mint', args: [a.address, parseUnits('100', 6)] }) });
  }
}, { timeout: 600_000 });

after(() => anvil?.kill('SIGKILL'));

test('a live ENS agent name resolves and verifies both ways', { skip: !RUN }, async () => {
  const r = await client().resolveAgent(SCOUT);
  assert.equal(r.verified, true, r.problems.join('; '));
  assert.equal(r.agentId, 11659n);
  assert.deepEqual(r.checks, { declared: true, ensip25: true, registrationFile: true, payee: true });
  assert.equal(r.paymentPreference[0].address, MOCK_USDC);
  // A registered ENSv2 subname, not a wildcard record: the agent's own key holds the name token.
  const reg = parseAbi(['function getTokenId(uint256) view returns (uint256)', 'function ownerOf(uint256) view returns (address)']);
  const tokenId = await pub.readContract({ address: SUBNAMES, abi: reg, functionName: 'getTokenId', args: [BigInt(labelhash('scout'))] });
  assert.equal(await pub.readContract({ address: SUBNAMES, abi: reg, functionName: 'ownerOf', args: [tokenId] }), r.payee);
});

test('fundByName pays the named agent in its preferred token, and release writes its reputation', { skip: !RUN }, async () => {
  const pp = client(requester);
  const agent = await pp.resolveAgent(SCOUT);
  const before = await bal(agent.payee);
  const rep0 = await pp.reputation(agent.agentId);
  const taskId = taskIdFor('ens-e2e:1');
  const f = await pp.fundByName({ name: SCOUT, taskId, amount: 3_000_000n, verifier: verifier.address, deadline: soon() });
  assert.equal(f.agent.agentId, 11659n);
  const task = await pp.getTask({ taskId, requester: requester.address });
  assert.equal(task.token, MOCK_USDC);
  const v = client(verifier);
  const resultHash = resultHashOf('ens-e2e deliverable');
  const signature = await v.signRelease({ taskId, requester: requester.address, resultHash, score: 88 });
  const rel = await v.release({ taskId, requester: requester.address, resultHash, score: 88, signature });
  assert.equal(rel.feedbackRecorded, true);
  assert.equal((await bal(agent.payee)) - before, 3_000_000n);
  assert.equal((await pp.reputation(agent.agentId)).count, rep0.count + 1n);
});

test('a name whose address no longer matches the agent payee is refused before any money moves', { skip: !RUN }, async () => {
  await asOwner('setAddress', [dnsEncode(FORGE), 60n, requester.address]);
  const pp = client(requester);
  const r = await pp.resolveAgent(FORGE);
  assert.equal(r.verified, false);
  assert.equal(r.checks.payee, false);
  const b = await bal(requester.address);
  await assert.rejects(pp.fundByName({ name: FORGE, taskId: taskIdFor('ens-e2e:hijack'), amount: 1_000_000n, verifier: verifier.address, deadline: soon() }), /refusing to pay/);
  assert.equal(await bal(requester.address), b);
});

test('a name that withdraws its ENSIP-25 attestation is refused', { skip: !RUN }, async () => {
  await asOwner('setText', [dnsEncode(SCOUT), agentRegistrationKey(sepolia.id, NETWORKS.sepolia.identity, 11659), '']);
  const r = await client().resolveAgent(SCOUT);
  assert.equal(r.verified, false);
  assert.equal(r.checks.ensip25, false);
  await asOwner('setText', [dnsEncode(SCOUT), agentRegistrationKey(sepolia.id, NETWORKS.sepolia.identity, 11659), '1']);
  assert.equal((await client().resolveAgent(SCOUT)).verified, true);
});

test('MCP: an agent resolves and pays an ENS name over stdio', { skip: !RUN, timeout: 180_000 }, async () => {
  const t = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../src/mcp.js', import.meta.url))],
    env: { ...process.env, PROOFPAY_NETWORK: 'sepolia', PROOFPAY_ESCROW: escrow, PROOFPAY_RPC_URL: RPC, PROOFPAY_PRIVATE_KEY: requesterKey },
  });
  const mcp = new Client({ name: 'ens-e2e', version: '0' });
  await mcp.connect(t);
  try {
    const call = async (name, args) => {
      const r = await mcp.callTool({ name, arguments: args });
      if (r.isError) throw new Error(r.content[0].text);
      return JSON.parse(r.content[0].text);
    };
    const r = await call('proofpay_resolve_name', { name: SCOUT });
    assert.equal(r.verified, true);
    const f = await call('proofpay_fund_by_name', { name: SCOUT, task_ref: 'ens-e2e:mcp', amount: '1.5', verifier: verifier.address });
    assert.equal(f.agentId, '11659');
    assert.equal(getAddress(f.token), MOCK_USDC);
    const task = await call('proofpay_get_task', { escrow_id: f.escrowId });
    assert.equal(task.amount ?? task.task?.amount, '1500000');
    const refused = await mcp.callTool({ name: 'proofpay_fund_by_name', arguments: { name: FORGE, task_ref: 'ens-e2e:mcp2', amount: '1', verifier: verifier.address } });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /refusing to pay/);
  } finally {
    await mcp.close();
  }
});
