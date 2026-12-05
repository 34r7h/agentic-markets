// The LEASH agent: Claude (Claude Code, headless) with the five leash_* MCP tools and nothing else. It decides whom to
// hire, in what token and how much, and files a request when the payment is over its cap. It holds no key and has no
// shell, file or web tool: the leash is the whole of what it can do.
//   node agent/run.mjs "<the job>"        LEASH_AGENT=buyer (default)
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const agent = process.env.LEASH_AGENT || 'buyer';
const job = process.argv.slice(2).join(' ') || 'Hire scout.leashed.eth for 2 USDC to scout the WETH/USDC pool, task "scout-pool-1".';
const cfg = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'leash-')), 'mcp.json');
fs.writeFileSync(cfg, JSON.stringify({ mcpServers: { leash: { command: 'node', args: [path.join(HERE, '..', 'src', 'mcp.js')], env: { LEASH_AGENT: agent } } } }));

const system = [
  `You are ${agent}, an AI agent on a LEASH: you spend only through the leash_* tools, from a governed account whose owner set your daily cap.`,
  'Before paying anyone, call leash_resolve on the name and pay only a name whose five checks are all true; never pay a name that fails, and say which check failed.',
  'Call leash_spending first. If a payment is over what remains today, do not retry it: call leash_request so the owner can approve it with one tap.',
  'Never try to change your cap, approve a request, or reach any other tool. Report each tool result plainly, with its tx link if it has one.',
].join(' ');

// --tools '' removes every built-in tool (a deny list misses any tool it does not name); --strict-mcp-config leaves only
// the leash server, so the five leash_* tools are the whole tool set. --allowedTools pre-approves them for -p.
const LEASH_TOOLS = ['leash_resolve', 'leash_pay', 'leash_request', 'leash_spending', 'leash_pending'].map((t) => `mcp__leash__${t}`);
const r = spawnSync('claude', [
  '-p', job, '--append-system-prompt', system, '--mcp-config', cfg, '--strict-mcp-config',
  '--tools', '', '--allowedTools', LEASH_TOOLS.join(','),
  '--output-format', process.env.LEASH_OUTPUT || 'text', '--max-turns', '12',
], { stdio: ['ignore', 'inherit', 'inherit'], cwd: path.join(HERE, '..') });
process.exit(r.status ?? 1);
