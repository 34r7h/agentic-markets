// Read-only state of LEASH on Tachi Bitcoin Signet: nothing is signed or broadcast.
//   - the owner's and agent's free VTXOs, balances and EVM nonces;
//   - the owner's L1 signet UTXOs (only the Taurus vault deposit path spends them);
//   - when deployments/tachi-signet.json exists: each contract's code, the cap, today's spend, token balances, requests.
import * as wa from "@tachibtc/taurus-wallet-aggregator";
import { client, loadOwner, loadAgent, vtxosOf, read, ABIS, loadDeployments, RPC } from "./lib.mjs";

const owner = loadOwner();
const agent = loadAgent();

const info = await client.getNodeInfo().catch((e) => ({ error: e.message }));
console.log(`node ${RPC}: ${info.error ? "unreachable: " + info.error : `chain ${info.chain_id || info.network}, height ${info.latest_block_height ?? info.height ?? "?"}`}`);

for (const k of [owner, agent]) {
  const [vtxos, nonce] = await Promise.all([vtxosOf(k.xonly), client.getEvmNonce(k.xonly)]);
  const total = vtxos.reduce((s, v) => s + BigInt(v.amount), 0n);
  console.log(`\n${k.role.toUpperCase()}  ${k.tachiAddress}\n  evm ${k.evm}  nonce ${nonce}\n  free VTXOs: ${vtxos.length}, ${total} sats`);
  for (const v of vtxos.slice(0, 8)) console.log(`    ${v.id}  ${v.amount} sats`);
  if (vtxos.length > 8) console.log(`    ... ${vtxos.length - 8} more`);
}

const l1 = await wa.getUtxos(wa.SIGNET, owner.l1Address).catch((e) => ({ error: e.message }));
if (l1.error) console.log(`\nowner L1 ${owner.l1Address}: lookup failed (${l1.error})`);
else {
  const sum = l1.reduce((s, u) => s + u.value, 0);
  console.log(`\nowner L1 ${owner.l1Address}: ${l1.length} UTXOs, ${sum} sats (signet BTC, for the vault deposit path only)`);
  for (const u of l1) console.log(`    ${u.txid}:${u.vout}  ${u.value} sats  ${u.status?.confirmed ? "confirmed" : "unconfirmed"}`);
}

const d = loadDeployments();
if (!d?.contracts?.LeashLite) {
  console.log("\nno deployment recorded in deployments/tachi-signet.json yet");
  process.exit(0);
}
const { leash: leashAbi, token: tokenAbi } = ABIS();
const { LeashLite: leash, LeashTestToken: token } = d.contracts;
console.log("");
for (const [name, addr] of Object.entries(d.contracts)) {
  const code = await client.getEvmCode(addr).catch((e) => ({ error: e.message }));
  console.log(`${name} ${addr}: ${code.error ? "lookup failed: " + code.error : `${(code.code.length - 2) / 2} bytes of code`}`);
}
const r = (fn, args, abi = leashAbi, to = leash) => read(abi, to, fn, args).catch((e) => `error: ${e.message}`);
const [ownerOf, agentOf, cap, spent, left, reqs, held] = await Promise.all([
  r("owner"), r("agent"), r("dailyCap", [token]), r("spentToday", [token]), r("remainingToday", [token]), r("requestCount"),
  r("balanceOf", [leash], tokenAbi, token),
]);
console.log(`leash owner ${ownerOf}, agent ${agentOf}`);
console.log(`cap ${cap}, spent today (UTC) ${spent}, remaining ${left}, leash holds ${held} (LEASHTEST, 6 decimals)`);
const STATUS = ["NONE", "PENDING", "APPROVED", "CANCELLED", "EXPIRED"];
for (let id = 1n; typeof reqs === "bigint" && id <= reqs; id++) {
  const q = await r("requestOf", [id]);
  if (typeof q === "string") console.log(`  request #${id}: ${q}`);
  else console.log(`  request #${id}: ${STATUS[q[4]]}  ${q[2]} to ${q[1]}  expires ${new Date(Number(q[5]) * 1000).toISOString()}`);
}
