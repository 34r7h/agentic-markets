// Builds the owner miniapp into one self-contained index.html: one inline script (viem bundled by esbuild), no
// importmap, no inline on*= handlers, under 512 KB. Addresses come from deployments/ at build time; no key is read
// except to derive the team verifier's public address (LEASH_VERIFIERS overrides), which the page flags requests against.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { privateKeyToAccount } from 'viem/accounts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const LIMIT = 512 * 1024;

const dep = JSON.parse(fs.readFileSync(path.join(REPO, 'deployments', 'sepolia.json'), 'utf8'));
const fleet = JSON.parse(fs.readFileSync(path.join(REPO, 'deployments', 'sepolia-fleet.json'), 'utf8'));

function verifiers() {
  if (process.env.LEASH_VERIFIERS) return process.env.LEASH_VERIFIERS.split(',').map((s) => s.trim()).filter(Boolean);
  const f = path.join(os.homedir(), '.config', 'proofpay-ethglobal', 'verifier.key');
  if (!fs.existsSync(f)) return [];
  const k = fs.readFileSync(f, 'utf8').trim();
  return [privateKeyToAccount(k.startsWith('0x') ? k : `0x${k}`).address];
}

const TOKENS = {
  [dep.external.WETH.toLowerCase()]: { symbol: 'WETH', decimals: 18 },
  [dep.external.USDC.toLowerCase()]: { symbol: 'USDC', decimals: 6 },
};
const wanted = new Set(['dailyCap', 'spentToday', 'remainingToday', 'requestIdsOf', 'requestOf', 'escrowIdFor', 'Paid', 'Requested', 'Approved', 'Cancelled', 'CapSet', 'RefundForwarded', 'MAX_TTL']);
const DATA = {
  chainId: dep.chainId,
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
const html = tpl.replace('/*STYLE*/', () => css).replace('/*SCRIPT*/', () => js);

const problems = [];
if (Buffer.byteLength(html) >= LIMIT) problems.push(`index.html is ${Buffer.byteLength(html)} bytes, over ${LIMIT}`);
if (/<script[^>]*importmap/i.test(html)) problems.push('importmap present');
if ((html.match(/<script\b/gi) || []).length !== 1) problems.push('more than one script tag');
if (/<[a-z][^>]*\son[a-z]+\s*=/i.test(tpl)) problems.push('inline on*= handler in the template');
if (/\.innerHTML\s*=|insertAdjacentHTML|document\.write/.test(fs.readFileSync(path.join(HERE, 'src', 'app.js'), 'utf8'))) problems.push('innerHTML/insertAdjacentHTML/document.write in app.js');
if (problems.length) { console.error(problems.join('\n')); process.exit(1); }
fs.writeFileSync(path.join(HERE, 'index.html'), html);
console.log(`miniapp/index.html ${Buffer.byteLength(html)} bytes (limit ${LIMIT}), ${DATA.agents.length} agents, ${DATA.verifiers.length} known verifier(s)`);
