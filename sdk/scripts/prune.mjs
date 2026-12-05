// Prunes leashed agents: node scripts/prune.mjs <label>   or   node scripts/prune.mjs --below <average reputation>
// --below runs one prune-and-regrow cycle (src/fleet.js evolve): every name live on chain whose ERC-8004 reputation
// (from the escrow) averages under the threshold is pruned; agents with no feedback yet are kept. --respawn spawns a
// fresh agent in each pruned agent's place (<label>-2, -3, ...). scripts/evolve.mjs runs the cycle on a timer.
import { parseArgs } from 'node:util';
import { evolve, prune } from '../src/fleet.js';

const { values: o, positionals: [label] } = parseArgs({
  allowPositionals: true,
  options: { below: { type: 'string' }, respawn: { type: 'boolean', default: false } },
});
const big = (_k, v) => (typeof v === 'bigint' ? v.toString() : v);
if (label) {
  const r = await prune({ label });
  console.log(JSON.stringify({ pruned: label, verifiedAfter: r.verifiedAfter, addressAfter: r.addressAfter, clearTx: r.entry.clearTx, unregisterTx: r.entry.unregisterTx }, big, 2));
} else if (o.below !== undefined) {
  console.log(JSON.stringify(await evolve({ below: o.below, respawn: o.respawn }), big, 2));
} else {
  console.error('usage: prune.mjs <label> | --below <reputation> [--respawn]');
  process.exit(2);
}
