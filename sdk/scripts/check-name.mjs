// The five payer checks for a name, read fresh from chain: node scripts/check-name.mjs <name>
import { resolveAgent } from '../src/fleet.js';

const name = process.argv[2];
if (!name) { console.error('usage: check-name.mjs <name>'); process.exit(2); }
const r = await resolveAgent(name);
const big = (_k, v) => (typeof v === 'bigint' ? v.toString() : v);
console.log(JSON.stringify({ name: r.name, verified: r.verified, checks: r.checks, problems: r.problems, agentId: r.agentId, payee: r.payee, leash: r.leash, paymentPreference: r.paymentPreference }, big, 2));
process.exitCode = r.verified ? 0 : 1;
