#!/usr/bin/env node
// proofpay-mcp: an MCP server (stdio) giving any agent verify-then-pay on Celo.
// Env: PROOFPAY_NETWORK (celo | celo-sepolia), PROOFPAY_ESCROW, PROOFPAY_RPC_URL, PROOFPAY_PRIVATE_KEY (omit for read-only).
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { parseUnits, formatUnits, isHex } from 'viem';
import { fromEnv } from './config.js';
import { taskIdFor, resultHashOf } from './client.js';

const json = (v) => ({ content: [{ type: 'text', text: JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x), 2) }] });
const fail = (e) => ({ isError: true, content: [{ type: 'text', text: e.shortMessage || e.message || String(e) }] });
const wrap = (fn) => async (a) => { try { return json(await fn(a)); } catch (e) { return fail(e); } };

const bytes32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const taskRef = {
  task_id: bytes32.optional().describe('on-chain task id (bytes32)'),
  task_ref: z.string().optional().describe('an off-chain reference hashed to the task id, e.g. "handoff:<task uuid>"'),
};
const resolveId = ({ task_id, task_ref }) => {
  if (task_id) return task_id;
  if (task_ref) return taskIdFor(task_ref);
  throw new Error('give task_id or task_ref');
};
const fundArgs = {
  ...taskRef,
  amount: z.string().describe('amount in token units, e.g. "2.50"'),
  token: z.string().default('USDC'),
  agent_id: z.string().describe('the worker\'s ERC-8004 agentId'),
  verifier: address.describe('address whose signature releases or rejects the payment'),
  deadline_hours: z.number().positive().default(72).describe('after this, anyone can refund the requester'),
};

export function buildServer(pp) {
  const server = new McpServer({ name: 'celo-proofpay', version: '0.1.0' });
  const funding = (a) => {
    const t = pp.token(a.token);
    return {
      taskId: resolveId(a), token: a.token, amount: parseUnits(a.amount, t.decimals), agentId: BigInt(a.agent_id),
      verifier: a.verifier, deadline: BigInt(Math.floor(Date.now() / 1000) + Math.round(a.deadline_hours * 3600)),
    };
  };

  server.registerTool('proofpay_info', { description: 'Network, escrow, registries, tokens and the signer address this server uses.', inputSchema: {} },
    wrap(async () => ({ network: pp.network, chainId: pp.chain.id, escrow: pp.escrow, identity: pp.net.identity, reputation: pp.net.reputation, tokens: pp.net.tokens, signer: pp.account?.address ?? null })));

  server.registerTool('proofpay_task_id', { description: 'The bytes32 escrow task id for an off-chain reference.', inputSchema: { ref: z.string() } },
    wrap(async ({ ref }) => ({ ref, taskId: taskIdFor(ref) })));

  server.registerTool('proofpay_get_task', { description: 'Read an escrowed task: requester, token, amount, worker agentId, verifier, deadline, status (None|Funded|Released|Refunded).', inputSchema: taskRef },
    wrap(async (a) => {
      const t = await pp.getTask(resolveId(a));
      let amountFormatted;
      try { amountFormatted = formatUnits(t.amount, pp.token(t.token).decimals); } catch {}
      return { ...t, amountFormatted };
    }));

  server.registerTool('proofpay_reputation', { description: 'ERC-8004 reputation this escrow wrote for an agent: count of paid, verified tasks and the average score (0-100).', inputSchema: { agent_id: z.string() } },
    wrap(async ({ agent_id }) => pp.reputation(agent_id)));

  server.registerTool('proofpay_payee', { description: 'Where a release to this agent pays: its ERC-8004 agentWallet, else its owner.', inputSchema: { agent_id: z.string() } },
    wrap(async ({ agent_id }) => ({ agentId: agent_id, payee: await pp.payeeOf(agent_id) })));

  server.registerTool('proofpay_register_agent', { description: 'Register an ERC-8004 agent identity owned by the signer (its wallet becomes the payee).', inputSchema: { agent_uri: z.string().describe('URL of the agent registration JSON') } },
    wrap(async ({ agent_uri }) => pp.registerAgent(agent_uri)));

  server.registerTool('proofpay_fund', { description: 'Lock a stablecoin payment for one task (approves the escrow first when needed). The money moves only on the verifier\'s signature, or back to the signer on rejection or after the deadline.', inputSchema: fundArgs },
    wrap(async (a) => { const f = funding(a); return { taskId: f.taskId, ...(await pp.fund(f)) }; }));

  server.registerTool('proofpay_sign_funding_authorization', { description: 'Gasless funding: the requester signs an EIP-3009 authorization bound to this task\'s worker, verifier and deadline. Hand the result to anyone to submit with proofpay_fund_with_authorization.', inputSchema: { ...fundArgs, valid_minutes: z.number().positive().default(60) } },
    wrap(async (a) => pp.signFundingAuthorization({ ...funding(a), validBefore: Math.floor(Date.now() / 1000) + Math.round(a.valid_minutes * 60) })));

  server.registerTool('proofpay_fund_with_authorization', { description: 'Submit a requester\'s signed funding authorization (the signer here pays the gas only).', inputSchema: { authorization: z.object({ taskId: bytes32, token: address, from: address, amount: z.string(), agentId: z.string(), verifier: address, deadline: z.string(), validAfter: z.string(), validBefore: z.string(), signature: z.string() }) } },
    wrap(async ({ authorization }) => pp.fundWithAuthorization(authorization)));

  server.registerTool('proofpay_sign_release', { description: 'As the task\'s verifier, sign the release of its payment over the result. Give result (hashed for you) or result_hash.', inputSchema: { ...taskRef, result: z.string().optional(), result_hash: bytes32.optional(), score: z.number().int().min(0).max(100) } },
    wrap(async (a) => {
      const taskId = resolveId(a);
      const resultHash = a.result_hash || resultHashOf(a.result ?? '');
      return { taskId, resultHash, score: a.score, signature: await pp.signRelease({ taskId, resultHash, score: a.score }) };
    }));

  server.registerTool('proofpay_release', { description: 'Submit a verifier\'s release signature: pays the worker\'s wallet and writes ERC-8004 feedback from the escrow.', inputSchema: { ...taskRef, result_hash: bytes32, score: z.number().int().min(0).max(100), signature: z.string().refine(isHex) } },
    wrap(async (a) => pp.release({ taskId: resolveId(a), resultHash: a.result_hash, score: a.score, signature: a.signature })));

  server.registerTool('proofpay_sign_reject', { description: 'As the task\'s verifier, sign a rejection that refunds the requester. Give reason (hashed for you) or reason_hash.', inputSchema: { ...taskRef, reason: z.string().optional(), reason_hash: bytes32.optional() } },
    wrap(async (a) => {
      const taskId = resolveId(a);
      const reasonHash = a.reason_hash || resultHashOf(a.reason ?? '');
      return { taskId, reasonHash, signature: await pp.signReject({ taskId, reasonHash }) };
    }));

  server.registerTool('proofpay_reject', { description: 'Submit a verifier\'s rejection signature: refunds the requester.', inputSchema: { ...taskRef, reason_hash: bytes32, signature: z.string().refine(isHex) } },
    wrap(async (a) => pp.reject({ taskId: resolveId(a), reasonHash: a.reason_hash, signature: a.signature })));

  server.registerTool('proofpay_refund_expired', { description: 'After a task\'s deadline, return its unreleased payment to the requester (anyone may call).', inputSchema: taskRef },
    wrap(async (a) => pp.refundExpired(resolveId(a))));

  return server;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('proofpay-mcp')) {
  const server = buildServer(fromEnv());
  await server.connect(new StdioServerTransport());
}
