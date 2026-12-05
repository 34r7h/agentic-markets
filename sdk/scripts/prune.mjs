// Prunes leashed agents: node scripts/prune.mjs <label>   or   node scripts/prune.mjs --below <average reputation>
// --below prunes every live agent whose ERC-8004 reputation (from the escrow) averages under the threshold; agents
// with no feedback yet are kept. --respawn spawns a fresh agent in each pruned agent's place (<label>-2, -3, ...).
import { parseArgs } from 'node:util';
import { formatUnits } from 'viem';
import { fleetState, prune, reputationOf, spawn } from '../src/fleet.js';

const { values: o, positionals: [label] } = parseArgs({
  allowPositionals: true,
  options: { below: { type: 'string' }, respawn: { type: 'boolean', default: false } },
});
const live = Object.entries(fleetState().agents || {}).filter(([, a]) => !a.prunedAt);
let targets = [];
if (label) targets = [label];
else if (o.below !== undefined) {
  for (const [l, a] of live) {
    if (!a.agentId) continue;
    const rep = await reputationOf(a.agentId);
    console.log(l, 'agent', a.agentId, 'reputation', rep);
    if (rep.count > 0n && rep.average < Number(o.below)) targets.push(l);
  }
} else {
  console.error('usage: prune.mjs <label> | --below <reputation> [--respawn]');
  process.exit(2);
}
const big = (_k, v) => (typeof v === 'bigint' ? v.toString() : v);
for (const l of targets) {
  const before = fleetState().agents[l];
  const r = await prune({ label: l });
  console.log(JSON.stringify({ pruned: l, verifiedAfter: r.verifiedAfter, addressAfter: r.addressAfter, clearTx: r.entry.clearTx, unregisterTx: r.entry.unregisterTx }, big, 2));
  if (o.respawn) {
    const base = l.replace(/-\d+$/, '');
    let n = 2;
    while (fleetState().agents?.[`${base}-${n}`]) n++;
    // the cap in whole units as an exact decimal string (a float loses base units: 0.1 WETH is not 1e17/1e18 in floats)
    const s = await spawn({ label: `${base}-${n}`, cap: formatUnits(BigInt(before.cap), before.decimals), token: before.token });
    console.log(JSON.stringify({ respawned: `${base}-${n}`, verified: s.checks?.verified, pending: s.pending }, big, 2));
  }
}
if (!targets.length) console.log('nothing to prune');
