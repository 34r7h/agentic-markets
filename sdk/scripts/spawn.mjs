// Spawns a leashed agent: node scripts/spawn.mjs <label> --cap <amount> [--token WETH|USDC|0x..] [--account 0x..] [--description ".."]
//   [--service ".."] [--price "<amount> <SYMBOL>"] [--mcp <url>]   (agent-endpoint[web] is its directory card)
// See src/fleet.js for the steps. Prints the fleet entry and the five payer checks read back from chain.
import { parseArgs } from 'node:util';
import { spawn } from '../src/fleet.js';

const { values: o, positionals: [label] } = parseArgs({
  allowPositionals: true,
  options: { cap: { type: 'string' }, token: { type: 'string', default: 'USDC' }, account: { type: 'string' }, 'agent-key': { type: 'string' }, description: { type: 'string' }, service: { type: 'string' }, price: { type: 'string' }, mcp: { type: 'string' } },
});
if (!label || !/^[a-z0-9-]{1,40}$/.test(label) || !o.cap) {
  console.error('usage: spawn.mjs <label> --cap <amount> [--token WETH|USDC|0x..] [--account 0x..] [--description ".."]');
  process.exit(2);
}
const r = await spawn({ label, cap: o.cap, token: o.token, account: o.account, agentKeyFile: o['agent-key'], description: o.description || `${label}, a leashed agent`, service: o.service, price: o.price,
  endpoints: o.mcp ? { mcp: o.mcp } : undefined });
const big = (_k, v) => (typeof v === 'bigint' ? v.toString() : v);
console.log(JSON.stringify({ entry: r.entry, pending: r.pending, capOnChain: r.capOnChain, checks: r.checks && { verified: r.checks.verified, checks: r.checks.checks, problems: r.checks.problems, leash: r.checks.leash } }, big, 2));
if (r.pending || !r.checks?.verified) process.exitCode = 1;
