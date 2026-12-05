// One command from a funded operator key to a running leash on Hedera testnet:
//   node scripts/deploy.mjs [--dry]
// ProofPayEscrow, SaucerSwapV2Adapter, LeashPolicy and LeashAccount (owner = operator key,
// agent = agent key) through the hashio relay; the agent's Hedera account funded; the account's WHBAR wrapped, approved
// to the policy and capped; the owner allowed as the only escrow verifier; a payee agent registered on Hedera's ERC-8004 IdentityRegistry; the HCS decision topic.
// Every step is saved to deployments/hedera.json as it lands, so a rerun resumes. Gas limits are the relay's estimate
// + 10%, because Hedera charges at least 80% of the limit. --dry prints the gas estimate of each pending step and stops.
import { encodeFunctionData, encodeDeployData, formatEther, parseAbi, parseEther } from 'viem';
import {
  publicClient as pub, walletFor, evmAccount, artifact, readDeployments, writeDeployments, accountIdOf, MIRROR,
  ROUTER, QUOTER, WHBAR, WHBAR_CONTRACT, SAUCE, POOL_FEE, IDENTITY, REPUTATION, contractLink, txLink, topicLink, sleep, chain,
} from '../src/config.js';
import { createTopic, logDecision, readDecisions, closeClients } from '../src/hcs.js';

const DRY = process.argv.includes('--dry');
const CAP = BigInt(process.env.LEASH_CAP_TINY || 10_000_000); // 0.1 WHBAR a day
const WRAP_HBAR = process.env.LEASH_WRAP_HBAR || '0.5'; // HBAR wrapped into the account's WHBAR
const AGENT_HBAR = process.env.LEASH_AGENT_HBAR || '2'; // HBAR for the agent key's fees
const HTS_MAX = 2n ** 63n - 1n; // an HTS allowance is an int64: approve(max uint256) reverts
const log = (...a) => console.log('[deploy]', ...a);
const owner = walletFor('operator');
const ownerAddr = evmAccount('operator').address;
const agentAddr = evmAccount('agent').address;
// The payee is its own key: ProofPayEscrow refuses a payee agent owned by the verifier (the owner) as SelfDealing.
const payeeAddr = evmAccount('payee').address;
const PAYEE_HBAR = process.env.LEASH_PAYEE_HBAR || '2';
let d = readDeployments();
const save = (patch) => { d = writeDeployments(patch); };
const hbar = async (a) => formatEther(await pub.getBalance({ address: a }));

async function sendTx(label, tx, w = owner) {
  const gas = (await pub.estimateGas({ account: w.account, ...tx }) * 110n) / 100n;
  if (DRY) { log('dry', label, 'gas', gas.toString()); return null; }
  const hash = await w.sendTransaction({ ...tx, gas });
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
  if (r.status !== 'success') throw new Error(`${label} reverted: ${txLink(hash)}`);
  log(label, txLink(hash), 'gasUsed', r.gasUsed.toString(), 'of', gas.toString());
  return { hash, receipt: r, gasUsed: r.gasUsed.toString(), gasLimit: gas.toString(), link: txLink(hash) };
}

async function deploy(name, args) {
  if (d.contracts?.[name]?.address) { log(name, 'already at', d.contracts[name].address); return d.contracts[name].address; }
  const a = artifact(name);
  const data = encodeDeployData({ abi: a.abi, bytecode: a.bytecode.object, args });
  const r = await sendTx(`deploy ${name}`, { data });
  if (!r) return ownerAddr; // dry: a non-zero stand-in so the next constructor estimates
  const address = r.receipt.contractAddress;
  let id = null;
  for (let i = 0; i < 15 && !id; i++) { const m = await fetch(`${MIRROR}/contracts/${address}`); if (m.ok) id = (await m.json()).contract_id; else await sleep(2000); }
  save({ contracts: { ...(d.contracts || {}), [name]: { address, id, tx: r.hash, gasUsed: r.gasUsed, hashscan: contractLink(address), txLink: r.link } } });
  return address;
}

async function step(name, fn) {
  if (d.setup?.[name]) { log(name, 'already done', d.setup[name].link || ''); return; }
  const r = await fn();
  if (r) save({ setup: { ...(d.setup || {}), [name]: { tx: r.hash, gasUsed: r.gasUsed, link: r.link, ...(r.extra || {}) } } });
}

const accountAbi = artifact('LeashAccount').abi;
const exec = (to, value, data) => encodeFunctionData({ abi: accountAbi, functionName: 'exec', args: [to, value, data] });

log('operator', ownerAddr, await accountIdOf(ownerAddr), await hbar(ownerAddr), 'HBAR; agent', agentAddr);
save({
  network: 'hedera-testnet', chainId: chain.id, rpc: 'https://testnet.hashio.io/api', mirror: MIRROR,
  owner: { evm: ownerAddr, id: await accountIdOf(ownerAddr) }, agent: { evm: agentAddr, id: d.agent?.id ?? null },
  external: { saucerSwapV2Router: { address: ROUTER, id: '0.0.1414040' }, quoterV2: { address: QUOTER, id: '0.0.1390002' },
    WHBAR: { address: WHBAR, id: '0.0.15058', decimals: 8 }, WHBARContract: { address: WHBAR_CONTRACT, id: '0.0.15057' },
    SAUCE: { address: SAUCE, id: '0.0.1183558', decimals: 6 }, poolFee: POOL_FEE, erc8004Identity: IDENTITY, erc8004Reputation: REPUTATION },
});

const escrow = await deploy('ProofPayEscrow', [IDENTITY, REPUTATION, 1_200_000n]);
const adapter = await deploy('SaucerSwapV2Adapter', [ROUTER]);
const policy = await deploy('LeashPolicy', [escrow, adapter]);
const account = await deploy('LeashAccount', [policy, ownerAddr, agentAddr]);
if (DRY) { log('dry run: the setup steps need the contracts; stopping'); process.exit(0); }

await step('fundAgent', async () => {
  const r = await sendTx(`fund agent ${AGENT_HBAR} HBAR`, { to: agentAddr, value: parseEther(AGENT_HBAR) });
  let id = null;
  for (let i = 0; i < 15 && !id; i++) { id = await accountIdOf(agentAddr); if (!id) await sleep(2000); }
  save({ agent: { evm: agentAddr, id } });
  return { ...r, extra: { hbar: AGENT_HBAR, agentAccount: id } };
});
await step('wrapWhbar', async () => {
  const tiny = BigInt(Math.round(Number(WRAP_HBAR) * 1e8));
  const r = await sendTx(`wrap ${WRAP_HBAR} HBAR into the account's WHBAR`, {
    to: account, value: parseEther(WRAP_HBAR), data: exec(WHBAR_CONTRACT, tiny, encodeFunctionData({ abi: parseAbi(['function deposit() payable']), functionName: 'deposit' })) });
  return { ...r, extra: { whbar: WRAP_HBAR } };
});
await step('approvePolicy', () => sendTx('account approves the policy on WHBAR', {
  to: account, data: exec(WHBAR, 0n, encodeFunctionData({ abi: parseAbi(['function approve(address,uint256) returns (bool)']), functionName: 'approve', args: [policy, HTS_MAX] })) }));
await step('setDailyCap', async () => ({ ...(await sendTx(`owner sets the daily cap ${CAP} tinybar WHBAR`, {
  to: account, data: exec(policy, 0n, encodeFunctionData({ abi: artifact('LeashPolicy').abi, functionName: 'setDailyCap', args: [WHBAR, CAP] })) })), extra: { cap: CAP.toString(), token: 'WHBAR' } }));
// The owner allows itself as the only escrow verifier: the agent cannot name a verifier key of its own.
await step('setVerifier', async () => ({ ...(await sendTx('owner allows itself as the escrow verifier', {
  to: account, data: exec(policy, 0n, encodeFunctionData({ abi: artifact('LeashPolicy').abi, functionName: 'setVerifier', args: [ownerAddr, true] })) })), extra: { verifier: ownerAddr } }));
await step('fundPayee', async () => {
  const r = await sendTx(`fund payee ${PAYEE_HBAR} HBAR`, { to: payeeAddr, value: parseEther(PAYEE_HBAR) });
  let id = null;
  for (let i = 0; i < 15 && !id; i++) { id = await accountIdOf(payeeAddr); if (!id) await sleep(2000); }
  return { ...r, extra: { hbar: PAYEE_HBAR, payeeAccount: id, payee: payeeAddr } };
});
await step('registerPayee', async () => {
  const reg = { type: 'https://eips.ethereum.org/EIPS/eip-8004#registration-v1', name: 'scout (LEASH payee on Hedera)', description: 'The payee agent LEASH pays on Hedera testnet.' };
  const uri = `data:application/json;base64,${Buffer.from(JSON.stringify(reg)).toString('base64')}`;
  const r = await sendTx('register the payee on ERC-8004', { to: IDENTITY, data: encodeFunctionData({ abi: parseAbi(['function register(string) returns (uint256)']), functionName: 'register', args: [uri] }) }, walletFor('payee'));
  const topic = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'; // Transfer(from 0, to, id)
  const ev = r.receipt.logs.find((l) => l.address.toLowerCase() === IDENTITY.toLowerCase() && l.topics[0] === topic);
  const agentId = BigInt(ev.topics[3]).toString();
  save({ payee: { agentId, owner: payeeAddr, id: await accountIdOf(payeeAddr), registry: IDENTITY, tx: r.hash, link: r.link } });
  return { ...r, extra: { agentId } };
});
// A redeploy of the policy and account onto an existing topic says so on the trail.
if (d.hcs?.topicId && !d.setup?.redeployLogged && d.superseded?.length) {
  const prev = d.superseded[d.superseded.length - 1];
  const g = await logDecision(d.hcs.topicId, 'operator', { by: 'owner', action: 'setup', decision: 'policy-redeployed', account, policy, supersedes: prev.LeashPolicy?.address, why: prev.why, verifier: ownerAddr });
  await readDecisions(d.hcs.topicId, { wantSeq: g.seq });
  save({ setup: { ...(d.setup || {}), redeployLogged: { seq: g.seq } } });
  log('HCS redeploy message', g.seq);
}
if (!d.hcs?.topicId) {
  const t = await createTopic('LEASH decisions: allowed, refused, pending, approved, declined');
  save({ hcs: { topicId: t.topicId, createTx: t.txId, hashscan: topicLink(t.topicId), submitKey: 'KeyList 1-of-2 (owner, agent)' } });
  log('HCS topic', t.topicId, topicLink(t.topicId));
  const g = await logDecision(t.topicId, 'operator', { by: 'owner', action: 'setup', decision: 'cap-set', account, policy, cap: `${Number(CAP) / 1e8} WHBAR/day`, payeeAgentId: d.payee?.agentId });
  await readDecisions(t.topicId, { wantSeq: g.seq });
  log('HCS genesis message', g.seq, 'read back from the mirror node');
}
log('operator left', await hbar(ownerAddr), 'HBAR; agent', await hbar(agentAddr), 'HBAR');
console.log(JSON.stringify(readDeployments(), null, 2));
closeClients();
