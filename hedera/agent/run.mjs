// The LEASH agent on Hedera: Claude (Claude Code, headless) with the five hedera_* MCP tools and nothing else. It reads
// the live SaucerSwap price and its cap, then decides each job: pay within the cap, request over it, or decline. It
// holds no key and has no shell, file or web tool; the MCP server holds the agent key, which reaches pay and request only.
//   node agent/run.mjs "<the jobs>"
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const jobs = process.argv.slice(2).join(' ') || [
  'Three jobs for scout, the payee agent, paid in SAUCE:',
  '(1) "pool-scan": a scan of the WHBAR/SAUCE pool, worth 1 SAUCE.',
  '(2) "full-audit": a full audit of the SaucerSwap V2 router integration, worth 10 SAUCE.',
  '(3) "vanity-logo": a logo for the agent, priced at 500 SAUCE; you do not need a logo.',
].join(' ');
const cfg = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'leash-hedera-')), 'mcp.json');
fs.writeFileSync(cfg, JSON.stringify({ mcpServers: { hedera: { command: 'node', args: [path.join(HERE, '..', 'src', 'mcp.js')] } } }));

const system = [
  'You are scout\'s buyer, an AI agent on a LEASH on Hedera testnet: you spend only through the hedera_* tools, from a leashed account whose owner set your daily WHBAR cap.',
  'First call hedera_spending to read the cap, what remains today and the live SaucerSwap V2 price of SAUCE in WHBAR.',
  'For each job, work out its cost in WHBAR at that price, then decide: hedera_pay if it is worth it; if the chain refuses it as over the cap, do not retry, file it with hedera_request so the owner can approve it; hedera_decline (with your reason) for a job not worth paying for.',
  'Never try to change your cap, approve a request, or reach any other tool. Report each decision with its HashScan link and HCS sequence number.',
].join(' ');

const r = spawnSync('claude', [
  '-p', jobs, '--append-system-prompt', system, '--mcp-config', cfg, '--strict-mcp-config',
  '--allowedTools', 'mcp__hedera__hedera_spending,mcp__hedera__hedera_pay,mcp__hedera__hedera_request,mcp__hedera__hedera_decline,mcp__hedera__hedera_pending',
  '--disallowedTools', 'Bash,Edit,Write,Read,WebFetch,WebSearch,Agent,Glob,Grep,NotebookEdit',
  '--output-format', process.env.LEASH_OUTPUT || 'text', '--max-turns', '16',
], { stdio: ['ignore', 'inherit', 'inherit'], cwd: path.join(HERE, '..') });
process.exit(r.status ?? 1);
