// The board's in-browser recheck against the SDK's own checker, on the real auctioned jobs published to the handoff
// channel: the recheck must give the score the buyer's checker gives, and must catch a tampered answer, a wrong seller,
// a result that does not hash to what the escrow signed, and a buyer that wrote a lower score than the data supports.
//   node board/test/recheck.test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
// recheck.js is browser code importing viem; bundle it the way board/build.mjs does, against the SDK's viem
const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'recheck-')), 'recheck.mjs');
await build({ entryPoints: [path.join(HERE, '..', 'src', 'recheck.js')], bundle: true, format: 'esm', platform: 'node', outfile: tmp, nodePaths: [path.join(REPO, 'sdk', 'node_modules')], logLevel: 'error' });
const { recheck, verdict } = await import(pathToFileURL(tmp).href);
const { check } = await import(pathToFileURL(path.join(REPO, 'sdk', 'workers', 'oracle.js')).href);
const { publicClient: client } = await import(pathToFileURL(path.join(REPO, 'sdk', 'src', 'config.js')).href);
const { keccak256, stringToHex, decodeEventLog, parseAbi } = await import(pathToFileURL(path.join(REPO, 'sdk', 'node_modules', 'viem', '_esm', 'index.js')).href);

const fleet = JSON.parse(fs.readFileSync(path.join(REPO, 'deployments', 'sepolia-fleet.json'), 'utf8')).agents;
const keyOf = (name) => Object.values(fleet).find((a) => a.name === name)?.agentKey;
const pool = JSON.parse(fs.readFileSync(path.join(REPO, 'deployments', 'sepolia.json'), 'utf8')).swap.poolAddress;

const body = await (await fetch('https://handoff.lol/api/v1/channels/leashed-exchange/messages?limit=500')).json();
const msgs = (body.messages || []).map((m) => { try { return JSON.parse(m.message?.content?.text || ''); } catch { return null; } }).filter(Boolean);
const settled = new Map(msgs.filter((x) => x.type === 'settled').map((x) => [x.jobId, x]));
const proofs = new Map(msgs.filter((x) => x.type === 'proof' && typeof x.result === 'string').map((x) => [x.jobId, x]));
const awards = new Map(msgs.filter((x) => x.type === 'award').map((x) => [x.jobId, x]));
// ScorePayEscrow's Released (paid and refunded) and ProofPayEscrow's (amount): the auction settles on either
const releasedAbis = [
  parseAbi(['event Released(bytes32 indexed escrowId, uint256 indexed agentId, address indexed payee, uint256 paid, uint256 refunded, bytes32 resultHash, uint8 score)']),
  parseAbi(['event Released(bytes32 indexed escrowId, uint256 indexed agentId, address indexed payee, uint256 amount, bytes32 resultHash, uint8 score)']),
];
const jobs = msgs.filter((x) => x.type === 'delivery' && settled.has(x.jobId) && settled.get(x.jobId).releaseTx);
if (!jobs.length) { console.error('no settled auctioned job with a delivery on the channel'); process.exit(1); }

let fail = 0;
const ok = (cond, what) => { console.log(`${cond ? 'pass' : 'FAIL'}  ${what}`); if (!cond) fail += 1; };
for (const d of jobs) {
  const s = settled.get(d.jobId);
  const rc = await client.getTransactionReceipt({ hash: s.releaseTx });
  const base = { client, delivery: d.delivery, seller: d.seller, agentKey: keyOf(d.seller), pool, releaseBlock: rc.blockNumber };
  const r = await recheck(base);
  const sdkAtRelease = await check({ atBlock: rc.blockNumber }, d.delivery, { seller: d.seller });
  const sdkAtOnce = await check({ atBlock: BigInt(d.delivery.message.blockNumber) }, d.delivery, { seller: d.seller });
  const tag = `${d.seller} job ${d.jobId.slice(0, 10)}`;
  ok(r.low === sdkAtRelease.score && r.high === sdkAtOnce.score, `${tag}: recheck range ${r.low}-${r.high} equals the SDK checker's ${sdkAtRelease.score}-${sdkAtOnce.score}`);
  ok(verdict(s.score, r).ok, `${tag}: the score on the channel, ${s.score}, is reproduced`);

  const forged = structuredClone(d.delivery); forged.message.usdcPerWethE6 = String(BigInt(forged.message.usdcPerWethE6) * 101n / 100n);
  const rf = await recheck({ ...base, delivery: forged });
  ok(rf.high === 0 && rf.steps.some((x) => x.k === 'signer' && x.ok === false), `${tag}: an answer edited after signing scores 0 (signer no longer the seller's key)`);
  const other = s.seller === 'oracle-3.leashed.eth' ? 'oracle.leashed.eth' : 'oracle-3.leashed.eth';
  const rw = await recheck({ ...base, seller: other, agentKey: keyOf(other) });
  ok(rw.high === 0, `${tag}: the same answer claimed for another seller scores 0`);
  const lowball = Math.max(0, r.low - 39);
  ok(!verdict(lowball, r).ok && /underpaid/.test(verdict(lowball, r).text), `${tag}: a buyer writing ${lowball} instead is caught as underpaying`);

  const result = JSON.stringify({ job: { title: 'test', atBlock: d.delivery.message.blockNumber }, delivery: d.delivery, verdict: { score: s.score } });
  const proof = { result, resultHash: keccak256(stringToHex(result)) };
  const rb = await recheck({ ...base, delivery: null, payBlock: BigInt(d.delivery.message.blockNumber), proof });
  ok(rb.exact && rb.low === sdkAtOnce.score && rb.steps[0].ok === true, `${tag}: with a bound proof the score is exact, ${rb.low}`);
  const rt = await recheck({ ...base, delivery: null, proof: { ...proof, result: result.replace('"test"', '"tesT"') } });
  ok(rt.unbound && rt.high === 0, `${tag}: a proof edited by one character no longer hashes to the release and is refused`);

  // the proof the buyer published on the channel, against the resultHash in its own release transaction's Released event
  const pub = proofs.get(d.jobId);
  if (pub) {
    const rc = await client.getTransactionReceipt({ hash: s.releaseTx });
    const ev = rc.logs.flatMap((l) => releasedAbis.map((abi) => { try { return decodeEventLog({ abi, data: l.data, topics: l.topics }); } catch { return null; } })).find(Boolean);
    const pay = awards.get(d.jobId)?.payTx ? (await client.getTransactionReceipt({ hash: awards.get(d.jobId).payTx })).blockNumber : null;
    const rp = await recheck({ ...base, delivery: null, payBlock: pay, releaseBlock: rc.blockNumber, proof: { result: pub.result, resultHash: ev?.args.resultHash } });
    ok(ev && rp.exact && rp.steps.every((x) => x.ok !== false) && verdict(s.score, rp).ok,
      `${tag}: the published proof hashes to the release's resultHash ${ev?.args.resultHash.slice(0, 10)}, checked at block ${rp.steps.find((x) => x.k === 'when') ? JSON.parse(pub.result).job.atBlock : '?'}, score ${rp.low} reproduced exactly`);
  }
}
// the partial payments settled before results were published: their results rebuilt by sdk/scripts/recover-proofs.mjs
// must hash to the resultHash each release signed, and the score the escrow paid must be reproduced from the pool
const recovered = Object.entries(JSON.parse(fs.readFileSync(path.join(REPO, 'deployments', 'scorepay-proofs.json'), 'utf8')).proofs || {});
const ledger = fs.readFileSync(path.join(REPO, 'deployments', 'sepolia-scorepay.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
for (const [tx, result] of recovered) {
  const rec = ledger.find((x) => x.releaseTx.toLowerCase() === tx);
  const rc = await client.getTransactionReceipt({ hash: tx });
  const ev = rc.logs.map((l) => { try { return decodeEventLog({ abi: releasedAbis[0], data: l.data, topics: l.topics }); } catch { return null; } }).find(Boolean);
  const pay = (await client.getTransactionReceipt({ hash: rec.fundTx })).blockNumber;
  const base = { client, delivery: null, seller: rec.seller, agentKey: keyOf(rec.seller), pool, payBlock: pay, releaseBlock: rc.blockNumber };
  const r = await recheck({ ...base, proof: { result, resultHash: ev.args.resultHash } });
  const tag = `${rec.seller} release ${tx.slice(0, 10)}`;
  ok(r.steps[0].ok === true && verdict(ev.args.score, r).ok, `${tag}: the rebuilt result hashes to the release's resultHash, score ${ev.args.score} reproduced (${r.low}-${r.high})`);
  const rt = await recheck({ ...base, proof: { result: result.replace('"window"', '"windoW"'), resultHash: ev.args.resultHash } });
  ok(rt.unbound && rt.high === 0, `${tag}: the same result edited by one character is refused`);
}
fs.rmSync(path.dirname(tmp), { recursive: true, force: true });
console.log(fail ? `${fail} failed` : `all passed on ${jobs.length} auctioned job${jobs.length === 1 ? '' : 's'} and ${recovered.length} partial payment${recovered.length === 1 ? '' : 's'}`);
process.exit(fail ? 1 : 0);
