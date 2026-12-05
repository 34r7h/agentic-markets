// Everything that can be checked against Tachi Bitcoin Signet without funds. Nothing here is broadcast.
//  1. chain and fee rules from the node;
//  2. the owner's and agent's balances and EVM nonces;
//  3. both contracts' creation simulated on Tachi's own EVM (/tachi_evmCall with no `to`): real gas, under 1M;
//  4. a TxDeploy signed with the owner's key and decoded by the daemon (/tachi_txDecode), to prove the envelope;
//  5. a reverting simulation decodes to its custom error, which demo.mjs relies on;
//  6. the sats the deploy and demo reserve, from the measured gas.
import {
  client, loadOwner, loadAgent, initCode, simulate, gasLimitFor, decodeOnly, ABIS, RPC, MAX_GAS_PER_EVM_CALL, balanceOf,
} from "./lib.mjs";

const owner = loadOwner();
const agent = loadAgent();

const info = await client.getNodeInfo().catch((e) => ({ error: e.message }));
const fee = await client.getFeeEstimate().catch((e) => ({ error: e.message }));
console.log(`node ${RPC}: chain ${info.chain_id || info.network || JSON.stringify(info).slice(0, 120)}, height ${info.latest_block_height ?? info.height ?? "?"}`);
console.log(`fee estimate: ${JSON.stringify(fee)}`);

for (const k of [owner, agent]) {
  const [bal, nonce] = await Promise.all([balanceOf(k.xonly), client.getEvmNonce(k.xonly)]);
  console.log(`${k.role}: ${k.tachiAddress}  evm ${k.evm}  free ${bal} sats  evm nonce ${nonce}`);
}

const { leash: leashAbi } = ABIS();
const leashInit = initCode("LeashLite", [owner.evm, agent.evm]);
const sims = {};
for (const [name, data] of [
  ["LeashLite", leashInit],
  ["LeashTestToken", initCode("LeashTestToken", [owner.evm, 1_000_000_000n])],
]) {
  const s = await simulate({ from: owner.evm, data, abi: leashAbi });
  sims[name] = s;
  console.log(`simulated deploy ${name} on Tachi: ${s.ok ? "ok" : "FAILED " + s.error}, gas ${s.gasUsed} of ${MAX_GAS_PER_EVM_CALL}, init code ${(data.length - 2) / 2} bytes`);
}

// The demo stops unless a refusal's simulation decodes to the expected custom error, so check that Tachi's evmCall
// returns revert data: a constructor that must revert with OwnerIsAgent().
const rev = await simulate({ from: owner.evm, data: initCode("LeashLite", [owner.evm, owner.evm]), abi: leashAbi });
console.log(`simulated a reverting deploy on Tachi: ${rev.ok ? "UNEXPECTED success" : rev.error === "OwnerIsAgent()" ? "OwnerIsAgent() decoded, as the demo needs" : "UNEXPECTED " + rev.error}`);

// A signed TxDeploy, decoded by the daemon. The input is a placeholder VTXO id: the owner holds none yet.
const gasLimit = gasLimitFor(sims.LeashLite.gasUsed);
const placeholder = "00".repeat(32);
const d = await decodeOnly({ signer: owner, data: leashInit, gasLimit, inputs: [placeholder] }).catch((e) => ({ error: e.message }));
if (d.error) console.log(`txDecode: ${d.error}`);
else {
  const dec = d.decoded || {};
  console.log(`txDecode of a signed LeashLite TxDeploy (hash ${d.hash}, gasLimit ${gasLimit}, reserves ${d.reserve} sats): ${JSON.stringify(dec).slice(0, 400)}`);
}

// What the scripted run reserves: each tx sets aside ceil(gasLimit x 1 millisat / 1000) sats and refunds the unused gas.
const reserveOf = (g) => Math.ceil(Number(g) / 1000);
const plan = [
  ["deploy LeashLite", gasLimitFor(sims.LeashLite.gasUsed)],
  ["deploy LeashTestToken", gasLimitFor(sims.LeashTestToken.gasUsed)],
  ["setDailyCap (+ agent gas float output)", gasLimitFor(46_067)],
  ["agent pay under cap", gasLimitFor(85_751)],
  ["agent pay over cap (refused)", 120_000n],
  ["agent request (pending)", gasLimitFor(138_636)],
  ["owner approve", gasLimitFor(93_081)],
  ["agent setDailyCap (refused)", 120_000n],
  ["agent request #2", gasLimitFor(138_636)],
  ["agent approve own request (refused)", 120_000n],
  ["owner cancel #2", gasLimitFor(27_885)],
];
let total = 0;
for (const [label, g] of plan) {
  total += reserveOf(g);
  console.log(`  reserve ${String(reserveOf(g)).padStart(5)} sats  gasLimit ${String(g).padStart(7)}  ${label}`);
}
console.log(`sum of reserves if no refunds came back: ${total} sats (unused gas is refunded per tx)`);
