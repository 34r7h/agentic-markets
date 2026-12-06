// Every paid-by-the-score settlement on Sepolia, written once to the HCS topic: who was hired, the score the checker
// gave, what the seller took and what went back to the buyer, with the Sepolia release transaction that did it.
// A buyer on any chain can read a seller's record from Hedera's consensus log without trusting our board.
//   node scripts/mirror-scores.mjs            mirror the settlements not yet on the topic
//   node scripts/mirror-scores.mjs --dry      print what it would write
import fs from 'node:fs';
import path from 'node:path';
import { createPublicClient, http, parseAbiItem, formatUnits, getAddress } from 'viem';
import { sepolia } from 'viem/chains';
import { ROOT, readDeployments, topicLink } from '../src/config.js';
import { logDecision, readDecisions, closeClients } from '../src/hcs.js';

const SEPOLIA_RPC = process.env.SEPOLIA_RPC || 'https://rpc.sepolia.ethpandaops.io';
const dep = JSON.parse(fs.readFileSync(path.join(ROOT, 'deployments', 'sepolia.json'), 'utf8'));
const sp = dep.contracts?.ScorePayEscrow;
if (!sp?.address) throw new Error('no ScorePayEscrow in deployments/sepolia.json');
const fromBlock = BigInt(sp.block || sp.deployBlock || 12279189);
const topicId = readDeployments().hcs?.topicId;
if (!topicId) throw new Error('no HCS topic in deployments/hedera.json');

// names for the agent ids, from the fleet file when it has them
const names = {};
try {
  const fleet = JSON.parse(fs.readFileSync(path.join(ROOT, 'deployments', 'sepolia-fleet.json'), 'utf8'));
  for (const [label, a] of Object.entries(fleet.agents || {})) if (a?.agentId != null) names[String(a.agentId)] = a.ens || `${label}.leashed.eth`;
} catch {}

const pub = createPublicClient({ chain: sepolia, transport: http(SEPOLIA_RPC, { retryCount: 4, retryDelay: 1500 }) });
const released = parseAbiItem('event Released(bytes32 indexed escrowId, uint256 indexed agentId, address indexed payee, uint256 paid, uint256 refunded, bytes32 resultHash, uint8 score)');
const latest = await pub.getBlockNumber();
const logs = [];
for (let b = fromBlock; b <= latest; b += 9000n) {
  const to = b + 8999n > latest ? latest : b + 8999n;
  logs.push(...await pub.getLogs({ address: getAddress(sp.address), event: released, fromBlock: b, toBlock: to }));
}

const seen = new Set((await readDecisions(topicId)).filter((m) => m.app === 'scorepay').map((m) => m.tx));
const fresh = logs.filter((l) => !seen.has(l.transactionHash));
console.log(`${logs.length} settlements on ScorePayEscrow ${sp.address}, ${seen.size} already on HCS ${topicId}, ${fresh.length} to write`);

for (const l of fresh) {
  const { agentId, payee, paid, refunded, score, escrowId } = l.args;
  const total = paid + refunded;
  const msg = {
    app: 'scorepay', by: 'agent', action: 'settle', decision: score >= 100 ? 'paid' : score === 0 ? 'refunded' : 'partial',
    chain: 'sepolia', escrow: escrowId, agentId: agentId.toString(), seller: names[agentId.toString()] || payee,
    score: Number(score), price: formatUnits(total, 6), paid: formatUnits(paid, 6), refunded: formatUnits(refunded, 6), token: 'USDC',
    reason: `checker scored ${score}/100: seller took ${formatUnits(paid, 6)} of ${formatUnits(total, 6)} USDC, ${formatUnits(refunded, 6)} back to the buyer`,
    tx: l.transactionHash, block: l.blockNumber.toString(),
  };
  if (process.argv.includes('--dry')) { console.log(JSON.stringify(msg)); continue; }
  const r = await logDecision(topicId, 'agent', msg);
  console.log(`#${r.seq} ${msg.seller} ${msg.score} paid ${msg.paid} back ${msg.refunded} ${msg.tx} hcs ${r.txId}`);
}
// every firing the fleet made (sepolia-evolve.jsonl): the seller whose average fell under the bar, the three revocations,
// and the agent spawned in its place, so a seller's whole record, scores and dismissal, reads from one HCS topic
const fires = [];
try {
  for (const line of fs.readFileSync(path.join(ROOT, 'deployments', 'sepolia-evolve.jsonl'), 'utf8').split('\n').filter(Boolean)) {
    const e = JSON.parse(line); const f = e.fired; if (!f?.unregisterTx) continue;
    fires.push({
      app: 'scorepay', by: 'agent', action: 'fire', decision: 'fired', chain: 'sepolia', agentId: f.agentId, seller: f.name,
      jobs: f.jobs, average: f.average, below: e.below,
      reason: `average ${f.average} over ${f.jobs} jobs fell under ${e.below}: role revoked, ENS name cleared, ERC-8004 entry unregistered`,
      roleRevokedTx: f.roleRevokedTx, clearTx: f.clearTx, tx: f.unregisterTx,
      replacement: e.replacement ? { seller: e.replacement.name, agentId: e.replacement.agentId, registerTx: e.replacement.registerTx } : undefined,
    });
  }
} catch (err) { if (err.code !== 'ENOENT') throw err; }
for (const msg of fires.filter((m) => !seen.has(m.tx))) {
  if (process.argv.includes('--dry')) { console.log(JSON.stringify(msg)); continue; }
  const r = await logDecision(topicId, 'agent', msg);
  console.log(`#${r.seq} fired ${msg.seller} average ${msg.average} ${msg.tx} hcs ${r.txId}`);
}
// every paid-by-the-score settlement on Tachi Bitcoin Signet (tachi/scorepay.mjs): the same sellers and checkers,
// settled in LEASHTEST by ScorePayLite, so one topic holds a seller's record across both chains
let tachi = null;
try { tachi = JSON.parse(fs.readFileSync(path.join(ROOT, 'deployments', 'tachi-signet.json'), 'utf8')); } catch (err) { if (err.code !== 'ENOENT') throw err; }
for (const j of tachi?.scorepay?.jobs || []) {
  const tx = j.release?.hash;
  if (!tx || seen.has(tx)) continue;
  const msg = {
    app: 'scorepay', by: 'agent', action: 'settle', decision: j.score >= 100 ? 'paid' : j.score === 0 ? 'refunded' : 'partial',
    chain: 'tachi', escrow: j.escrowId, agentId: String(j.agentId), seller: j.seller, score: j.score,
    price: j.price.split(' ')[0], paid: j.paid, refunded: j.refunded, token: 'LEASHTEST',
    reason: `checker scored ${j.score}/100 against Uniswap v3 at Sepolia block ${j.checkedAtSepoliaBlock}: seller took ${j.paid} of ${j.price}, ${j.refunded} back to the buyer`,
    contract: tachi.contracts.ScorePayLite, tx, explorer: j.release.explorer,
  };
  if (process.argv.includes('--dry')) { console.log(JSON.stringify(msg)); continue; }
  const r = await logDecision(topicId, 'agent', msg);
  console.log(`#${r.seq} tachi ${msg.seller} ${msg.score} paid ${msg.paid} back ${msg.refunded} ${tx} hcs ${r.txId}`);
}
// every auction settlement that kept its preimage (sepolia-exchange.jsonl, PR #40): the exact text the checker scored,
// (no resultHash field: it fits one chunk only without it, and the reader recomputes it), so anyone can check keccak256(result) against Released.resultHash on ProofPayEscrow without our channel or board
const seenProof = new Set((await readDecisions(topicId)).filter((m) => m.action === 'proof').map((m) => m.tx));
let exchange = [];
try { exchange = fs.readFileSync(path.join(ROOT, 'deployments', 'sepolia-exchange.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch (err) { if (err.code !== 'ENOENT') throw err; }
for (const j of exchange.filter((e) => e.result && e.releaseTx && !seenProof.has(e.releaseTx))) {
  const msg = { app: 'scorepay', by: 'agent', action: 'proof', chain: 'sepolia', jobId: j.jobId, seller: j.seller, score: j.score, tx: j.releaseTx, result: j.result };
  const size = Buffer.byteLength(JSON.stringify({ v: 1, app: 'leash', ...msg, at: new Date().toISOString() }));
  if (size > 1024) { console.log(`proof ${j.jobId} is ${size} bytes, over one HCS chunk: not written`); continue; }
  if (process.argv.includes('--dry')) { console.log(size, JSON.stringify(msg)); continue; }
  const r = await logDecision(topicId, 'agent', msg);
  console.log(`#${r.seq} proof ${msg.seller} ${msg.score} ${msg.tx} hcs ${r.txId}`);
}
closeClients();
console.log(topicLink(topicId));
