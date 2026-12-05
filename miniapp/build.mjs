// Builds the owner miniapp into one self-contained index.html: one inline script (viem bundled by esbuild), no
// importmap, no inline on*= handlers, under 512 KB. Addresses come from deployments/ at build time and no key is read:
// the known verifiers are the ones each governed account names in deployments/sepolia.json (LEASH_VERIFIERS overrides).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const LIMIT = 512 * 1024;

const dep = JSON.parse(fs.readFileSync(path.join(REPO, 'deployments', 'sepolia.json'), 'utf8'));
const fleet = JSON.parse(fs.readFileSync(path.join(REPO, 'deployments', 'sepolia-fleet.json'), 'utf8'));

function verifiers() {
  if (process.env.LEASH_VERIFIERS) return process.env.LEASH_VERIFIERS.split(',').map((s) => s.trim()).filter(Boolean);
  const seen = new Map();
  for (const a of Object.values(dep.leashAccounts || {})) if (a?.verifier) seen.set(a.verifier.toLowerCase(), a.verifier);
  return [...seen.values()];
}

const TOKENS = {
  [dep.external.WETH.toLowerCase()]: { symbol: 'WETH', decimals: 18 },
  [dep.external.USDC.toLowerCase()]: { symbol: 'USDC', decimals: 6 },
};
const wanted = new Set(['dailyCap', 'spentToday', 'remainingToday', 'requestIdsOf', 'requestOf', 'escrowIdFor', 'Paid', 'Requested', 'Approved', 'Cancelled', 'CapSet', 'RefundForwarded', 'MAX_TTL']);
const DEV = process.env.LEASH_DEV === '1';
const DATA = {
  chainId: dep.chainId,
  dev: DEV,
  rpc: process.env.LEASH_RPC || 'https://rpc.sepolia.ethpandaops.io',
  relay: process.env.LEASH_RELAY || 'http://127.0.0.1:8787',
  policy: dep.contracts.LeashPolicy.address,
  policyBlock: dep.contracts.LeashPolicy.block,
  policyAbi: dep.contracts.LeashPolicy.abi.filter((x) => wanted.has(x.name)),
  escrow: dep.external.ProofPayEscrow,
  reputation: '0x8004B663056A597Dffe9eCcC1965A193B7388713',
  parent: fleet.parent.name,
  tokens: TOKENS,
  verifiers: verifiers(),
  agents: Object.entries(fleet.agents).map(([label, a]) => ({
    label, name: a.name, account: a.account, agentId: String(a.agentId), agentKey: a.agentKey, token: a.token,
    spawnedAt: a.spawnedAt, subnameTx: a.subnameTx,
  })),
  demoAccount: dep.leashAccounts?.demo?.account || null,
  extraAccounts: dep.leashAccounts?.demo?.account ? [dep.leashAccounts.demo.account] : [],
  builtAt: new Date().toISOString(),
};

const out = await build({
  entryPoints: [path.join(HERE, 'src', 'app.js')],
  bundle: true, minify: true, format: 'iife', target: 'es2022', write: false, legalComments: 'none',
  define: { __LEASH__: JSON.stringify(DATA) },
});
const js = out.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
const css = fs.readFileSync(path.join(HERE, 'src', 'style.css'), 'utf8');
const tpl = fs.readFileSync(path.join(HERE, 'src', 'index.html'), 'utf8');
// CSP: the one inline script and style by hash, network only to the build's RPC and relay (any loopback port in a dev build).
const sha = (t) => `'sha256-${crypto.createHash('sha256').update(t).digest('base64')}'`;
const connect = DEV ? 'http://127.0.0.1:* http://localhost:*' : '';
const csp = [
  "default-src 'none'", `script-src ${sha(js)}`, `style-src ${sha(css)}`, "img-src data:",
  `connect-src ${new URL(DATA.rpc).origin} ${new URL(DATA.relay).origin} ${connect}`.trim(),
  "base-uri 'none'", "form-action 'none'",
].join('; ');
const html = tpl.replace('/*CSP*/', () => csp).replace('/*STYLE*/', () => css).replace('/*SCRIPT*/', () => js);

const problems = [];
if (Buffer.byteLength(html) >= LIMIT) problems.push(`index.html is ${Buffer.byteLength(html)} bytes, over ${LIMIT}`);
if (/<script[^>]*importmap/i.test(html)) problems.push('importmap present');
if ((html.match(/<script\b/gi) || []).length !== 1) problems.push('more than one script tag');
if (/<[a-z][^>]*\son[a-z]+\s*=/i.test(tpl)) problems.push('inline on*= handler in the template');
if (/<!--/.test(js)) problems.push('<!-- inside the script');
if (!tpl.includes('/*CSP*/')) problems.push('template has no CSP slot');
if (/\.innerHTML\s*=|insertAdjacentHTML|document\.write/.test(fs.readFileSync(path.join(HERE, 'src', 'app.js'), 'utf8'))) problems.push('innerHTML/insertAdjacentHTML/document.write in app.js');
if (problems.length) { console.error(problems.join('\n')); process.exit(1); }
fs.writeFileSync(path.join(HERE, 'index.html'), html);
console.log(`miniapp/index.html ${Buffer.byteLength(html)} bytes (limit ${LIMIT}), ${DATA.agents.length} agents, ${DATA.verifiers.length} known verifier(s), rpc ${DATA.rpc}, relay ${DATA.relay}${DEV ? ', DEV (URL overrides on)' : ''}`);
