#!/usr/bin/env node
// hedera-leash-mcp: the agent's whole money surface on Hedera, over MCP (stdio). It holds the AGENT key only, which
// its LeashAccount lets reach pay and request and nothing else; there is no cap, approve, cancel or key tool.
// Every decision these tools make lands on the HCS topic before the tool returns.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { decline, pay, pending, request, spending } from './leash.js';
import { readDeployments, topicLink } from './config.js';

const big = (_k, v) => (typeof v === 'bigint' ? v.toString() : v);
const json = (v) => ({ content: [{ type: 'text', text: JSON.stringify(v, big, 2) }] });
const fail = (e) => ({ isError: true, content: [{ type: 'text', text: e.shortMessage || e.message || String(e) }] });
const wrap = (fn) => async (a) => { try { return json(await fn(a)); } catch (e) { return fail(e); } };

const server = new McpServer({ name: 'hedera-leash', version: '0.1.0' });
const work = {
  sauce: z.string().describe('how much SAUCE the payee is owed, e.g. "1" or "0.5"'),
  task: z.string().describe('what the payment buys; hashed into the escrow task id and written to the HCS log'),
};

server.registerTool('hedera_spending', {
  description: 'The leashed account on Hedera: its WHBAR daily cap, spent today, remaining, WHBAR balance, and the live SaucerSwap V2 price of 1 SAUCE in WHBAR. Call it before deciding.',
  inputSchema: {},
}, wrap(async () => {
  const s = await spending();
  return { ...s.human, account: s.account, hcsTopic: topicLink(readDeployments().hcs?.topicId) };
}));

server.registerTool('hedera_pay', {
  description: 'Pay the payee agent in SAUCE from the leashed account: WHBAR is swapped on SaucerSwap V2 (max in = live quote + 5%) and escrowed in ProofPayEscrow. The chain refuses it (CapExceeded) if max in is over what remains today; the refusal is logged too. Do not retry a refused payment: file it with hedera_request.',
  inputSchema: work,
}, wrap(({ sauce, task }) => pay({ sauce, task })));

server.registerTool('hedera_request', {
  description: 'File an over-cap payment for the owner to approve. It stays PENDING and moves nothing until the owner approves it.',
  inputSchema: { ...work, ttl_minutes: z.number().positive().max(1440).default(60) },
}, wrap(({ sauce, task, ttl_minutes }) => request({ sauce, task, ttlMinutes: ttl_minutes })));

server.registerTool('hedera_decline', {
  description: 'Decide not to spend on a job at all (too expensive for the value, not worth the cap, suspicious), and log why.',
  inputSchema: { task: z.string(), reason: z.string() },
}, wrap(({ task, reason }) => decline({ task, reason })));

server.registerTool('hedera_pending', {
  description: 'The account\'s requests and their status (PENDING, APPROVED, CANCELLED, EXPIRED).',
  inputSchema: {},
}, wrap(() => pending()));

await server.connect(new StdioServerTransport());
