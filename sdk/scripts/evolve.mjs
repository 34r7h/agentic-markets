// The fleet's prune-and-regrow loop: node scripts/evolve.mjs --below <average> [--every <minutes>] [--once]
// Each cycle reads the live names from chain, prunes every agent whose paid jobs average under --below (ERC-8004
// reputation the escrow wrote), and spawns a replacement with the same service, price, token and cap. Every cycle,
// with every transaction it sent, is appended to deployments/sepolia-evolve.jsonl; the console prints Etherscan links.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { REPO } from '../src/config.js';
import { evolve } from '../src/fleet.js';

const { values: o } = parseArgs({ options: { below: { type: 'string' }, every: { type: 'string', default: '10' }, once: { type: 'boolean', default: false } } });
if (o.below === undefined || !(Number(o.every) > 0)) {
  console.error('usage: evolve.mjs --below <average reputation 0-100> [--every <minutes>] [--once]');
  process.exit(2);
}
const LOG = path.join(REPO, 'deployments', 'sepolia-evolve.jsonl');
const tx = (h) => (h ? `https://sepolia.etherscan.io/tx/${h}` : 'none');

async function cycle() {
  const c = await evolve({ below: o.below, respawn: true });
  fs.appendFileSync(LOG, `${JSON.stringify(c)}\n`);
  console.log(`${c.at} live: ${c.live.join(', ')}`);
  for (const x of c.checked) console.log(`  ${x.label}: ${x.note || (x.jobs ? `${x.average}/100 over ${x.jobs} paid job(s)` : 'no paid jobs yet, kept')}`);
  for (const p of c.pruned) console.log(`  pruned ${p.label} (agent ${p.agentId}): role ${tx(p.roleRevokedTx)} records ${tx(p.clearTx)} name ${tx(p.unregisterTx)}`);
  for (const r of c.respawned) console.log(`  spawned ${r.label} for ${r.replaces} (agent ${r.agentId}, ${r.verified ? 'verified' : 'NOT verified'}): name ${tx(r.subnameTx)} records ${tx(r.recordsTx)}`);
  if (!c.pruned.length) console.log('  nothing under the bar this cycle');
}

await cycle();
if (!o.once) {
  let running = false;
  setInterval(async () => {
    if (running) return;
    running = true;
    try { await cycle(); } catch (e) { console.error(new Date().toISOString(), 'cycle failed:', e.shortMessage || e.message); } finally { running = false; }
  }, Number(o.every) * 60_000);
}
