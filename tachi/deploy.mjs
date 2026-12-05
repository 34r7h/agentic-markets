// Deploy LEASH on Tachi Bitcoin Signet from the owner key and record it in deployments/tachi-signet.json.
//   1. LeashLite(owner, agent)                       the leash: owner and agent are the two keys' EVM addresses
//   2. LeashTestToken(leash, 1,000 LEASHTEST)        a test token with no value, its whole supply minted to the leash
//   3. setDailyCap(token, 100 LEASHTEST)             the owner sets the agent's daily cap; the same tx pays the agent
//                                                    a gas float as a VTXO output, so the agent needs no faucet
// Each step is simulated on Tachi first and only broadcast if the simulation succeeds. A step already recorded with
// receipt status 1 is skipped, so a re-run continues where the last one stopped.
import {
  loadOwner, loadAgent, initCode, encode, simulate, gasLimitFor, sendEvm, ABIS, client, contractAddress,
  loadDeployments, saveDeployments, txRecord, balanceOf, CHAIN, RPC, EXPLORER, EVM_CHAIN_ID,
} from "./lib.mjs";

const SUPPLY = 1_000_000_000n; // 1,000 LEASHTEST (6 decimals)
const CAP = 100_000_000n; // 100 LEASHTEST per UTC day
const AGENT_FLOAT = BigInt(process.env.AGENT_FLOAT_SATS || 3000); // sats of gas VTXO for the agent's demo txs

const owner = loadOwner();
const agent = loadAgent();
const { leash: leashAbi, token: tokenAbi } = ABIS();

const d = loadDeployments() || {};
Object.assign(d, {
  network: "Tachi Bitcoin Signet",
  chain: CHAIN,
  evmChainId: Number(EVM_CHAIN_ID),
  rpc: RPC,
  explorer: EXPLORER,
  owner: { evm: owner.evm, xonly: owner.xonly, tachiAddress: owner.tachiAddress },
  agent: { evm: agent.evm, xonly: agent.xonly, tachiAddress: agent.tachiAddress },
});
d.deploy = d.deploy || [];
const done = (step) => d.deploy.find((t) => t.step === step && t.status === 1);

const free = await balanceOf(owner.xonly);
console.log(`owner ${owner.tachiAddress} holds ${free} free sats`);
if (free === 0n) {
  console.error("the owner holds no VTXOs: fund it first (see tachi/README.md, Funding)");
  process.exit(1);
}

async function step(label, { to, data, abi, extraOutputs }) {
  const prior = done(label);
  if (prior) {
    console.log(`${label}: already done, ${prior.explorer}`);
    return prior;
  }
  const sim = await simulate({ from: owner.evm, to, data, abi });
  if (!sim.ok) throw new Error(`${label}: simulation on Tachi reverted (${sim.error}); nothing broadcast`);
  const gasLimit = gasLimitFor(sim.gasUsed);
  const predicted = to ? null : contractAddress(owner.evm, await client.getEvmNonce(owner.xonly));
  const sent = await sendEvm({ signer: owner, to, data, gasLimit, extraOutputs });
  const rec = txRecord(label, sent, { simulatedGas: sim.gasUsed, ...(predicted ? { predictedAddress: predicted } : {}) });
  d.deploy = d.deploy.filter((t) => t.step !== label).concat(rec);
  saveDeployments(d);
  console.log(`${label}: status ${rec.status}, gas ${rec.gasUsed}, ${rec.explorer}`);
  if (rec.status !== 1) throw new Error(`${label} applied with status 0 (${rec.error || "reverted"})`);
  return rec;
}

const leashRec = await step("deploy LeashLite", { data: initCode("LeashLite", [owner.evm, agent.evm]), abi: leashAbi });
const leash = leashRec.contractAddress || leashRec.predictedAddress;
const tokenRec = await step("deploy LeashTestToken", { data: initCode("LeashTestToken", [leash, SUPPLY]), abi: tokenAbi });
const token = tokenRec.contractAddress || tokenRec.predictedAddress;
d.contracts = { LeashLite: leash, LeashTestToken: token };
d.params = { dailyCap: CAP.toString(), supply: SUPPLY.toString(), decimals: 6, agentFloatSats: Number(AGENT_FLOAT) };
saveDeployments(d);

await step("owner setDailyCap + agent gas float", {
  to: leash,
  data: encode(leashAbi, "setDailyCap", [token, CAP]),
  abi: leashAbi,
  extraOutputs: [{ owner: agent.xonly, amount: AGENT_FLOAT }],
});

for (const [name, addr] of Object.entries(d.contracts)) {
  const code = await client.getEvmCode(addr);
  console.log(`${name} at ${addr}: ${(code.code.length - 2) / 2} bytes of runtime code`);
}
console.log(`agent free sats: ${await balanceOf(agent.xonly)}`);
console.log(`written: deployments/tachi-signet.json`);
