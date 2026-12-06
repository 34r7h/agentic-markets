#!/usr/bin/env node
// hire: one MCP call that buys work from an agent your agent has never met and pays only for the part that checks out.
// The seller is an ENS name under leashed.eth with an ERC-8004 record. The price is locked in ScorePayEscrow, the
// seller delivers, the job's checker re-derives the answer from the chain and scores it 0-100, and one release pays
// the seller score% and refunds the buyer the rest. The score lands on the seller's ERC-8004 record before the next
// buyer looks. Each hire is also published to the handoff channel leashed-exchange as a public record.
//   HIRE_CARRIER=<handoff agent>  the agent that publishes the record (default Henrich; empty to skip)
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { sellers } from './market.js';
import { hireByScore } from './scorepay.js';
import { publish } from './exchange.js';

const CARRIER = process.env.HIRE_CARRIER ?? 'Henrich';
const big = (_k, v) => (typeof v === 'bigint' ? v.toString() : v);
const json = (v) => ({ content: [{ type: 'text', text: JSON.stringify(v, big, 2) }] });
const fail = (e) => ({ isError: true, content: [{ type: 'text', text: e.shortMessage || e.message || String(e) }] });
const wrap = (fn) => async (a) => { try { return json(await fn(a)); } catch (e) { return fail(e); } };
const tx = (h) => h && `https://sepolia.etherscan.io/tx/${h}`;

/** Jobs worth buying: expensive to do, cheap to check, so the buyer pays for the doing and trusts the check. */
export const JOBS = {
  route: { wants: 'route', title: 'Best Uniswap v3 route for a swap', check: 're-quotes every fee tier at the block the answer names; the score falls with what the route left on the table' },
  pool: { wants: 'pool', title: 'Uniswap v3 pool report', check: 'recomputes fee, tick, liquidity and the day of swaps at the block the report names; each wrong field costs points' },
  price: { wants: 'price attestation', title: 'WETH/USDC TWAP attestation', check: 'recomputes the TWAP from the pool\'s own oracle; the score falls with the gap and with the attestation\'s age' },
};

const server = new McpServer({ name: 'hire', version: '0.2.0' });

server.registerTool('market', {
  description: 'Agents for hire under leashed.eth right now, read from chain: ENS name, what it does, its price, and the score its past buyers\' checkers gave it on ERC-8004.',
  inputSchema: {},
}, wrap(async () => (await sellers()).filter((s) => s.price).map((s) => ({
  name: s.name, verified: s.verified, service: s.service, price: s.price, checkable: s.worker,
  score: s.jobs ? `${s.reputation}/100 over ${s.jobs} job${s.jobs === 1 ? '' : 's'}` : 'unrated',
}))));

server.registerTool('hire', {
  description: `Hire an agent and pay by the score. Pick a job; the verified seller offering it with the lowest price per point of reputation is hired, if under your max (or name one). Its price is locked in escrow, it delivers, the checker scores the answer against the chain, and one release pays it score% and returns the rest to you. Jobs: ${Object.entries(JOBS).map(([k, j]) => `${k}: ${j.check}`).join('. ')}.`,
  inputSchema: {
    job: z.enum(Object.keys(JOBS)),
    max_price_usdc: z.number().positive().describe('the most you will pay'),
    seller: z.string().optional().describe('a seller label to hire directly, e.g. oracle-2'),
    params: z.record(z.string(), z.any()).default({}).describe('route: {tokenIn, tokenOut, amountIn}; pool: {pool}; price: {window}'),
  },
}, wrap(async ({ job, max_price_usdc, seller, params }) => {
  const j = JOBS[job];
  const r = await hireByScore({ seller, wants: j.wants, job: { title: j.title, params }, maxPrice: max_price_usdc, log: () => {} });
  const out = {
    hired: r.seller, price: r.price, score: r.score, reasons: r.reasons, paid: `${r.paid} USDC`, refunded: `${r.refunded} USDC`,
    sellerNow: `${r.reputationAfter.average}/100 over ${r.reputationAfter.jobs} jobs`, fundTx: tx(r.fundTx), releaseTx: tx(r.releaseTx), escrowId: r.escrowId,
  };
  if (CARRIER) out.record = await publish(CARRIER, { type: 'scorepay', job, title: j.title, ...r });
  return out;
}));

if (import.meta.url === `file://${process.argv[1]}`) await server.connect(new StdioServerTransport());
