#!/usr/bin/env node
// leash-mcp: the agent's whole money surface, over MCP (stdio). Five tools and no more: resolve, pay, request,
// spending, pending. There is no cap, approve, role or key tool, because the agent's tools are the leash.
//   LEASH_AGENT=<label or name>   the fleet agent this server acts for (its account and signing key)
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { formatUnits, parseUnits, parseAbi } from 'viem';
import { publicClient as pub } from './config.js';
import { fleetAgent, pay, pending, request, resolveAgent, spending } from './leash.js';
import { preferredToken } from './ens.js';

const AGENT = process.env.LEASH_AGENT || 'buyer';
const big = (_k, v) => (typeof v === 'bigint' ? v.toString() : v);
const json = (v) => ({ content: [{ type: 'text', text: JSON.stringify(v, big, 2) }] });
const fail = (e) => ({ isError: true, content: [{ type: 'text', text: e.shortMessage || e.message || String(e) }] });
const wrap = (fn) => async (a) => { try { return json(await fn(a)); } catch (e) { return fail(e); } };
const meta = parseAbi(['function decimals() view returns (uint8)', 'function symbol() view returns (string)']);
const tokenInfo = async (address) => ({
  address,
  decimals: await pub.readContract({ address, abi: meta, functionName: 'decimals' }),
  symbol: await pub.readContract({ address, abi: meta, functionName: 'symbol' }),
});

/** The payee's preferred token sets the units of `amount`. */
async function amountOutFor(name, amount) {
  const r = await resolveAgent(name);
  const t = preferredToken(r.paymentPreference, 11155111) || fleetAgent(AGENT).token;
  const info = await tokenInfo(t);
  return { amountOut: parseUnits(String(amount), info.decimals), token: info };
}

function summary(r, token) {
  const out = { status: r.status, reason: r.reason, tx: r.tx && `https://sepolia.etherscan.io/tx/${r.tx}`, escrowId: r.escrowId, requestId: r.id };
  if (r.payee) out.payee = r.payee;
  if (r.p) {
    out.amountOut = `${formatUnits(r.p.amountOut, token.decimals)} ${token.symbol}`;
    out.maxIn = r.p.maxIn; out.tokenIn = r.p.tokenIn; out.remainingToday = r.remaining;
  }
  return out;
}

const server = new McpServer({ name: 'leash', version: '0.1.0' });
const payArgs = {
  name: z.string().describe('the payee agent\'s ENS name, e.g. scout.leashed.eth'),
  amount: z.string().describe('amount in the payee\'s preferred token (its ENSIP-31 payment-preference), e.g. "2"'),
  task: z.string().describe('what the payment is for; hashed into the escrow task id'),
};

server.registerTool('leash_resolve', {
  description: 'Read an agent name\'s five payer checks on chain (declared, ensip25, registrationFile, payee, consent). Pay only a name that verifies.',
  inputSchema: { name: z.string() },
}, wrap(async ({ name }) => {
  const r = await resolveAgent(name);
  return { name: r.name, verified: r.verified, checks: r.checks, problems: r.problems, agentId: r.agentId, payee: r.payee, leash: r.leash, preferredToken: preferredToken(r.paymentPreference, 11155111) };
}));

server.registerTool('leash_pay', {
  description: `Pay a verified agent by name from ${AGENT}'s leashed account, swapped through Uniswap into the payee's token if needed, escrowed until a verifier releases it. Refuses a name that fails a check, and refuses over today's cap (use leash_request).`,
  inputSchema: payArgs,
}, wrap(async ({ name, amount, task }) => {
  const { amountOut, token } = await amountOutFor(name, amount);
  return summary(await pay({ from: AGENT, to: name, amountOut, task }), token);
}));

server.registerTool('leash_request', {
  description: 'File an over-cap payment as PENDING for the owner\'s one tap. Nothing moves until the owner approves.',
  inputSchema: { ...payArgs, ttl_minutes: z.number().positive().max(1440).default(60) },
}, wrap(async ({ name, amount, task, ttl_minutes }) => {
  const { amountOut, token } = await amountOutFor(name, amount);
  return summary(await request({ from: AGENT, to: name, amountOut, task, ttlSec: Math.round(ttl_minutes * 60) }), token);
}));

server.registerTool('leash_spending', {
  description: `${AGENT}'s daily cap, spent today, remaining, balance and ERC-8004 reputation.`,
  inputSchema: {},
}, wrap(async () => {
  const s = await spending(AGENT);
  const t = await tokenInfo(s.token);
  const f = (x) => `${formatUnits(x, t.decimals)} ${t.symbol}`;
  return { ...s, cap: f(s.cap), spent: f(s.spent), remaining: f(s.remaining), balance: f(s.balance) };
}));

server.registerTool('leash_pending', {
  description: `${AGENT}'s requests waiting on the owner (all: include approved, cancelled, expired).`,
  inputSchema: { all: z.boolean().default(false) },
}, wrap(async ({ all }) => pending(AGENT, { all })));

await server.connect(new StdioServerTransport());
