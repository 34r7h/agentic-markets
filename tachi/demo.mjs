// The LEASH demo on Tachi Bitcoin Signet, in order, every step a real transaction with its receipt:
//   1. the agent pays under the cap                      -> allowed  (status 1)
//   2. the agent pays over the cap                       -> refused  (CapExceeded, status 0)
//   3. the agent requests the over-cap payment           -> pending  (requestOf reads PENDING)
//   4. the owner approves it                             -> approved (requestOf reads APPROVED, the payee is paid)
//   5. the agent tries to raise its own cap              -> refused  (NotOwner, status 0)
//      the agent files request #2 and tries to approve it itself -> refused (NotOwner, status 0); the owner cancels it
// Each step is simulated on Tachi first; the simulation must predict the expected outcome or the demo stops before
// broadcasting. A refusal is then broadcast too, so the chain holds the failed tx (it costs the agent a little gas).
// Pass --simulate-refusals-only to skip broadcasting the refusals. Every tx goes to deployments/tachi-signet.json.
import {
  loadOwner, loadAgent, encode, simulate, gasLimitFor, sendEvm, read, ABIS, loadDeployments, saveDeployments, txRecord, balanceOf,
} from "./lib.mjs";

const BROADCAST_REFUSALS = !process.argv.includes("--simulate-refusals-only");
const REFUSAL_GAS = 120_000; // a fixed limit for txs that revert: enough for the role or cap check, nothing more
const PAYEE = "0x000000000000000000000000000000000000bEEF"; // a fixed payee for the demo
const UNIT = 1_000_000n; // LEASHTEST has 6 decimals
const STATUS = ["NONE", "PENDING", "APPROVED", "CANCELLED", "EXPIRED"];

const owner = loadOwner();
const agent = loadAgent();
const { leash: leashAbi, token: tokenAbi } = ABIS();
const d = loadDeployments();
if (!d?.contracts?.LeashLite) {
  console.error("no deployment: run `node deploy.mjs` first");
  process.exit(1);
}
const { LeashLite: leash, LeashTestToken: token } = d.contracts;

const cap = (await read(leashAbi, leash, "dailyCap", [token]));
const spent = await read(leashAbi, leash, "spentToday", [token]);
if (spent !== 0n && !process.argv.includes("--force")) {
  console.error(`the leash already spent ${spent} today (UTC): the demo's step 1 needs a fresh day. Re-run after 00:00 UTC, or pass --force.`);
  process.exit(1);
}
console.log(`leash ${leash}, token ${token}, cap ${cap / UNIT} LEASHTEST/day; agent holds ${await balanceOf(agent.xonly)} free sats`);

const run = { startedAt: new Date().toISOString(), broadcastRefusals: BROADCAST_REFUSALS, steps: [] };
d.demo = d.demo || [];
d.demo.push(run);
const save = () => saveDeployments(d);

async function step(n, label, { signer, fn, args, expect }) {
  const data = encode(leashAbi, fn, args);
  const sim = await simulate({ from: signer.evm, to: leash, data, abi: leashAbi });
  const simOutcome = sim.ok ? "ok" : sim.error;
  const wantOk = expect === "ok";
  if (wantOk ? !sim.ok : sim.ok || !String(sim.error).startsWith(expect)) {
    run.steps.push({ n, step: label, from: signer.role, call: `${fn}(${args.join(", ")})`, expected: expect, simulated: simOutcome, broadcast: false });
    save();
    throw new Error(`step ${n} (${label}): expected ${expect}, Tachi simulation answered ${simOutcome}; stopped before broadcasting`);
  }
  const rec = { n, step: label, from: signer.role, call: `${fn}(${args.join(", ")})`, expected: expect, simulated: simOutcome };
  if (!wantOk && !BROADCAST_REFUSALS) {
    Object.assign(rec, { broadcast: false, outcome: `refused in simulation: ${sim.error}` });
  } else {
    const gasLimit = wantOk ? gasLimitFor(sim.gasUsed) : BigInt(REFUSAL_GAS);
    const sent = await sendEvm({ signer, to: leash, data, gasLimit });
    Object.assign(rec, txRecord(label, sent), { n, broadcast: true });
    const asExpected = wantOk ? sent.receipt.status === 1 : sent.receipt.status === 0;
    rec.outcome = asExpected ? (wantOk ? "allowed" : `refused on chain: ${sim.error}`) : `UNEXPECTED status ${sent.receipt.status}`;
    if (!asExpected) {
      run.steps.push(rec);
      save();
      throw new Error(`step ${n} (${label}): receipt status ${sent.receipt.status}, expected ${wantOk ? 1 : 0}`);
    }
  }
  run.steps.push(rec);
  save();
  console.log(`${n}. ${label}: ${rec.outcome}${rec.explorer ? "  " + rec.explorer : ""}`);
  return rec;
}

const requestState = async (id) => {
  const [, , amount, , status] = await read(leashAbi, leash, "requestOf", [id]);
  return { amount: amount.toString(), status: STATUS[status] };
};
const nextId = async () => (await read(leashAbi, leash, "requestCount")) + 1n;

// 1. under the cap: allowed
await step(1, "agent pays 40 under the 100/day cap", { signer: agent, fn: "pay", args: [token, PAYEE, 40n * UNIT, "0x" + "01".padStart(64, "0")], expect: "ok" });

// 2. over the cap: refused
await step(2, "agent pays 80 more, past the cap", { signer: agent, fn: "pay", args: [token, PAYEE, 80n * UNIT, "0x" + "02".padStart(64, "0")], expect: "CapExceeded" });

// 3. request: pending
const id1 = await nextId();
await step(3, "agent requests 250 past the cap", { signer: agent, fn: "request", args: [token, PAYEE, 250n * UNIT, "0x" + "03".padStart(64, "0"), 86_400n], expect: "ok" });
run.steps.at(-1).request = { id: id1.toString(), ...(await requestState(id1)) };
save();
console.log(`   request #${id1}: ${run.steps.at(-1).request.status}`);

// 4. owner approves: approved
await step(4, `owner approves request #${id1}`, { signer: owner, fn: "approve", args: [id1], expect: "ok" });
run.steps.at(-1).request = { id: id1.toString(), ...(await requestState(id1)) };
save();
console.log(`   request #${id1}: ${run.steps.at(-1).request.status}`);

// 5. the agent cannot raise its cap or approve its own request
await step(5, "agent tries setDailyCap to raise its own cap", { signer: agent, fn: "setDailyCap", args: [token, 1_000_000n * UNIT], expect: "NotOwner" });
const id2 = await nextId();
await step(5, "agent files request #2", { signer: agent, fn: "request", args: [token, PAYEE, 500n * UNIT, "0x" + "05".padStart(64, "0"), 86_400n], expect: "ok" });
await step(5, `agent tries to approve its own request #${id2}`, { signer: agent, fn: "approve", args: [id2], expect: "NotOwner" });
await step(5, `owner cancels request #${id2}`, { signer: owner, fn: "cancel", args: [id2], expect: "ok" });
run.steps.at(-1).request = { id: id2.toString(), ...(await requestState(id2)) };

run.final = {
  dailyCap: (await read(leashAbi, leash, "dailyCap", [token])).toString(),
  spentToday: (await read(leashAbi, leash, "spentToday", [token])).toString(),
  payeeBalance: (await read(tokenAbi, token, "balanceOf", [PAYEE])).toString(),
  leashBalance: (await read(tokenAbi, token, "balanceOf", [leash])).toString(),
};
run.finishedAt = new Date().toISOString();
save();
console.log(`final: cap ${run.final.dailyCap}, spent today ${run.final.spentToday}, payee ${run.final.payeeBalance}, leash ${run.final.leashBalance} (6 decimals)`);
console.log("written: deployments/tachi-signet.json");
