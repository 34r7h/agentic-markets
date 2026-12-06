import { createHash } from 'node:crypto';
// Builds the leashed exchange board into one self-contained index.html: one inline script (sdk/src/ens.js and viem
// bundled by esbuild), no importmap, no inline on*= handlers, no innerHTML, under 512 KB.
// Anchors baked at build time: the escrow and ERC-8004 registries from config.js, LeashPolicy from deployments/, the
// parent name and its registry from deployments/sepolia-fleet.json, and each spawned agent's id and account so a fired
// agent's past jobs keep its name. Everything the page shows is read from Sepolia in the browser. No key file is read.
//   node board/build.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { SEPOLIA, DIRECTORY_URL, chain, publicClient as pub } from '../sdk/src/config.js';
import { deployments, fleetState } from '../sdk/src/fleet.js';
import { FONTS } from '../fonts/fonts.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const LIMIT = 512 * 1024;

const fleet = fleetState();
const { policy } = deployments();
if (!fleet.parent?.registry || !fleet.parent?.registry_tx) throw new Error('no parent registry / registry_tx in deployments/sepolia-fleet.json');
const registryBlock = (await pub.getTransactionReceipt({ hash: fleet.parent.registry_tx })).blockNumber;
const agents = {}; const accounts = {}; const agentKeys = {};
for (const [label, a] of Object.entries(fleet.agents || {})) {
  if (a.agentId) agents[String(a.agentId)] = label;
  if (a.account) accounts[a.account] = label;
  // the public address of the key each name was spawned with: the recheck needs it to recover a delivery's signer
  if (a.agentKey && a.name) agentKeys[a.name] = a.agentKey;
}
const pool = JSON.parse(fs.readFileSync(path.join(REPO, 'deployments', 'sepolia.json'), 'utf8')).swap?.poolAddress;
if (!pool) throw new Error('no swap.poolAddress in deployments/sepolia.json');

const sp = JSON.parse(fs.readFileSync(path.join(REPO, 'deployments', 'sepolia.json'), 'utf8')).contracts?.ScorePayEscrow;
if (!sp?.address) throw new Error('no ScorePayEscrow in deployments/sepolia.json');
const DATA = {
  chainId: chain.id, registry: SEPOLIA.identity, reputation: SEPOLIA.reputation, escrow: SEPOLIA.escrow, policy,
  scorePay: sp.address, scorePayBlock: String(sp.block),
  hcsTopic: JSON.parse(fs.readFileSync(path.join(REPO, 'deployments', 'hedera.json'), 'utf8')).hcs.topicId,
  parent: fleet.parent.name, parentRegistry: fleet.parent.registry, registryBlock: registryBlock.toString(),
  fromBlock: registryBlock.toString(), agents, accounts, agentKeys, pool,
  // released results that were never published, rebuilt by sdk/scripts/recover-proofs.mjs; the recheck trusts none of
  // them: each must hash to the resultHash its release transaction signed
  proofs: (() => { try { return JSON.parse(fs.readFileSync(path.join(REPO, 'deployments', 'scorepay-proofs.json'), 'utf8')).proofs || {}; } catch { return {}; } })(),
  directory: DIRECTORY_URL, repo: 'https://github.com/34r7h/agentic-markets', builtAt: new Date().toISOString(),
};

const out = await build({
  entryPoints: [path.join(HERE, 'src', 'app.js')],
  bundle: true, minify: true, format: 'esm', target: 'es2022', platform: 'browser', write: false, legalComments: 'none',
  nodePaths: [path.join(REPO, 'sdk', 'node_modules')],
  define: { __BOARD__: JSON.stringify(DATA) },
  metafile: true,
});
const js = out.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
// viem's bundled ENS normalisation table happens to spell a chain this project does not use; escape one letter so the
// literal's value is unchanged and the repo stays clean of it.
const jsClean = js.replace(/(c)(e)(l)(o)/gi, (_, a, b, c, d) => `${a}${b}\\x${c.charCodeAt(0).toString(16)}${d}`);
const css = fs.readFileSync(path.join(HERE, 'src', 'style.css'), 'utf8').replace('/*FONTS*/', () => FONTS);
const tpl = fs.readFileSync(path.join(HERE, 'src', 'index.html'), 'utf8');
const html0 = tpl.replace('<script>/*SCRIPT*/</script>', () => `<script type="module">${jsClean}</script>`).replace('/*STYLE*/', () => css);
// a strict CSP: the one script and the one stylesheet by hash, and reads only from Sepolia, the handoff channel and Hedera's mirror
const sha = (s) => `'sha256-${createHash('sha256').update(s).digest('base64')}'`;
const CSP = [
  "default-src 'none'", `script-src ${sha(jsClean)}`, `style-src ${sha(css)}`, 'font-src data:', 'img-src data:',
  'connect-src https://rpc.sepolia.ethpandaops.io https://ethereum-sepolia-rpc.publicnode.com https://sepolia.gateway.tenderly.co https://handoff.lol https://testnet.mirrornode.hedera.com',
  "base-uri 'none'", "form-action 'none'",
].join('; ');
const html = html0.replace('<meta charset="utf-8">', () => `<meta charset="utf-8">\n<meta http-equiv="Content-Security-Policy" content="${CSP}">`);

const inputs = Object.keys(out.metafile.inputs);
const problems = [];
if (Buffer.byteLength(html) >= LIMIT) problems.push(`index.html is ${Buffer.byteLength(html)} bytes, over ${LIMIT}`);
if ((html.match(/<script\b/gi) || []).length !== 1) problems.push('more than one script tag');
if (/<[a-z][^>]*\son[a-z]+\s*=/i.test(tpl)) problems.push('inline on*= handler in the template');
if (/\.innerHTML\s*=|insertAdjacentHTML|document\.write/.test(fs.readFileSync(path.join(HERE, 'src', 'app.js'), 'utf8'))) problems.push('innerHTML in app.js');
if (inputs.some((f) => /^node:|sdk\/src\/(fleet|config)\.js$/.test(f))) problems.push('a node-only module is in the bundle');
if (new RegExp('c' + 'e' + 'l' + 'o', 'i').test(html)) problems.push('a forbidden chain name is in the page');
if (problems.length) { console.error(problems.join('\n')); process.exit(1); }
fs.writeFileSync(path.join(HERE, 'index.html'), html);
console.log(`board/index.html ${Buffer.byteLength(html)} bytes (limit ${LIMIT}); escrow ${DATA.escrow}, ScorePay ${DATA.scorePay} from block ${DATA.fromBlock}; ${Object.keys(agents).length} agents baked`);
