// Paid by the score on Tachi Bitcoin Signet. The same jobs the Sepolia exchange sells (a signed TWAP, a best route,
// a pool report), done by the same sellers under leashed.eth, checked by the same code, settled on Tachi:
//   1. deploy ScorePayLite (token LEASHTEST, verifier = the buyer agent's key) unless deployments has one
//   2. the owner takes a budget off its LeashLite (withdraw) and approves ScorePayLite for it
//   3. per seller: resolve its ENS name on Sepolia (all five checks must pass, the payee comes from there),
//      the owner funds the seller's price, the seller's worker does the job, the service's own checker scores it
//      against Uniswap v3 on Sepolia, and the buyer agent's release pays score% and refunds the rest
// Every tx is simulated on Tachi first and goes to deployments/tachi-signet.json under `scorepay`.
//   node scorepay.mjs [oracle,oracle-3,quant,scout]
import { keccak256, stringToHex, getAddress } from "viem";
import {
  loadOwner, loadAgent, encode, simulate, gasLimitFor, sendEvm, read, artifact, initCode, loadDeployments, saveDeployments, txRecord, balanceOf,
} from "./lib.mjs";
import { sellers, workerFor, checkerFor } from "../sdk/src/market.js";
import { resolveAgent } from "../sdk/src/fleet.js";
import { publicClient as pub } from "../sdk/src/config.js";

const UNIT = 1_000_000n; // LEASHTEST has 6 decimals, as USDC
const BUDGET = 20n * UNIT;
const labels = (process.argv[2] || "oracle,oracle-3,quant,scout").split(",");
const big = (k, v) => (typeof v === "bigint" ? v.toString() : v);

const owner = loadOwner();
const agent = loadAgent();
const spAbi = artifact("ScorePayLite").abi;
const leashAbi = artifact("LeashLite").abi;
const tokenAbi = artifact("LeashTestToken").abi;
const d = loadDeployments();
const { LeashLite: leash, LeashTestToken: token } = d.contracts;
d.scorepay = d.scorepay || { jobs: [] };
const save = () => saveDeployments(d);

async function tx(label, signer, to, abi, fn, args, extra = {}) {
  const data = encode(abi, fn, args);
  const sim = await simulate({ from: signer.evm, to, data, abi });
  if (!sim.ok) throw new Error(`${label}: Tachi simulation refused ${fn}: ${sim.error}; nothing broadcast`);
  const sent = await sendEvm({ signer, to, data, gasLimit: gasLimitFor(sim.gasUsed) });
  if (sent.receipt.status !== 1) throw new Error(`${label}: ${sent.hash} status ${sent.receipt.status} ${sent.receipt.error || ""}`);
  const rec = txRecord(label, sent, { from: signer.role, call: fn, ...extra });
  console.log(`  ${label}: ${sent.explorer} (gas ${sent.receipt.gas_used})`);
  return rec;
}

// 1. deploy
if (!d.contracts.ScorePayLite) {
  const data = initCode("ScorePayLite", [token, agent.evm]);
  const sim = await simulate({ from: owner.evm, data });
  if (!sim.ok) throw new Error(`deploy simulation refused: ${sim.error}`);
  const sent = await sendEvm({ signer: owner, data, gasLimit: gasLimitFor(sim.gasUsed) });
  if (sent.receipt.status !== 1 || !sent.receipt.contract_address) throw new Error(`deploy failed: ${sent.hash}`);
  d.contracts.ScorePayLite = getAddress(sent.receipt.contract_address);
  d.scorepay.deploy = txRecord("deploy ScorePayLite", sent, { verifier: agent.evm, token });
  save();
  console.log(`ScorePayLite ${d.contracts.ScorePayLite} ${sent.explorer} (gas ${sent.receipt.gas_used})`);
}
const sp = d.contracts.ScorePayLite;
const [verifier] = [await read(spAbi, sp, "verifier")];
if (getAddress(verifier) !== getAddress(agent.evm)) throw new Error(`ScorePayLite's verifier ${verifier} is not the buyer agent ${agent.evm}`);

// 2. budget
const bal = async (a) => read(tokenAbi, token, "balanceOf", [a]);
if ((await bal(owner.evm)) < BUDGET) {
  d.scorepay.setup = d.scorepay.setup || [];
  d.scorepay.setup.push(await tx("withdraw budget off the leash", owner, leash, leashAbi, "withdraw", [token, owner.evm, BUDGET]));
  save();
}
if ((await read(tokenAbi, token, "allowance", [owner.evm, sp])) < BUDGET) {
  d.scorepay.setup = d.scorepay.setup || [];
  d.scorepay.setup.push(await tx("approve ScorePayLite", owner, token, tokenAbi, "approve", [sp, BUDGET * 100n]));
  save();
}

// 3. jobs
const live = await sellers();
for (const label of labels) {
  const s = live.find((x) => x.label === label);
  if (!s) { console.log(`${label}: not a live seller under leashed.eth, skipped`); continue; }
  const r = await resolveAgent(s.name);
  if (!s.verified || !r.payee) { console.log(`${s.name}: fails the five checks, never hired`); continue; }
  const w = await workerFor(label);
  const check = await checkerFor(label);
  if (!w || !check) { console.log(`${s.name}: runs no worker, skipped`); continue; }
  const amount = BigInt(Math.round(Number(s.price.split(" ")[0]) * 1e6));
  const job = { title: `${s.service}`, params: {} };
  const task = `${agent.evm}->${s.name}: ${job.title} @${Date.now()}`;
  const escrowId = keccak256(stringToHex(task));
  console.log(`hire ${s.name} for ${amount} LEASHTEST micro-units, payee ${r.payee}`);
  const rec = { at: new Date().toISOString(), chain: "tachi", seller: s.name, agentId: s.agentId, payee: r.payee, price: `${Number(amount) / 1e6} LEASHTEST`, job: job.title, escrowId, task };
  rec.fund = await tx(`fund ${s.name}`, owner, sp, spAbi, "fund", [escrowId, r.payee, amount, task]);
  let delivery = null, error = null;
  try { delivery = await w.serve(job.params, { agentKeyFile: s.keyFile }); } catch (err) { error = err.shortMessage || err.message; }
  const atBlock = await pub.getBlockNumber();
  const verdict = await check({ ...job, atBlock }, delivery, { seller: s.name });
  if (error) verdict.reasons.unshift(`worker failed: ${error}`);
  console.log(`  score ${verdict.score}/100 ${verdict.reasons.join("; ") || "matches the chain"} (checked at Sepolia block ${atBlock})`);
  const resultHash = keccak256(stringToHex(JSON.stringify({ job, delivery, verdict }, big)));
  const before = await bal(r.payee);
  rec.release = await tx(`release ${s.name}`, agent, sp, spAbi, "release", [escrowId, resultHash, verdict.score]);
  const paid = (await bal(r.payee)) - before;
  const expected = (amount * BigInt(verdict.score)) / 100n;
  if (paid !== expected) throw new Error(`${s.name}: payee received ${paid}, the score says ${expected}`);
  const [, , , open] = await read(spAbi, sp, "escrows", [escrowId]);
  if (open) throw new Error(`${s.name}: escrow still open after release`);
  Object.assign(rec, { score: verdict.score, reasons: verdict.reasons, checkedAtSepoliaBlock: atBlock.toString(), resultHash, paid: `${Number(paid) / 1e6}`, refunded: `${Number(amount - paid) / 1e6}` });
  d.scorepay.jobs.push(JSON.parse(JSON.stringify(rec, big)));
  save();
  console.log(`  paid ${rec.paid}, refunded ${rec.refunded} LEASHTEST`);
}
console.log(`owner ${await balanceOf(owner.xonly)} sats, agent ${await balanceOf(agent.xonly)} sats left`);
