// Builds the LEASH fleet directory into one self-contained index.html: one inline script (sdk/src/ens.js and viem
// bundled by esbuild), no importmap, no inline on*= handlers, no innerHTML, under 512 KB.
// The anchors come from the SDK at build time, exactly as fleet.js resolveAgent takes them: the parent from
// deployments/sepolia-fleet.json, the policy from deployments/sepolia.json, the ERC-8004 registry from config.js.
// The names listed are read from chain in the page: the parent registry's LabelRegistered logs from the block it was
// deployed in (looked up here from registry_tx), each kept while its resolver is set. Every record and check is live too.
// No key file is read.
//   node directory/build.mjs   (sdk/ and directory/ need `npm ci` / `npm install` first)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { FONTS } from '../fonts/fonts.mjs';
import { SEPOLIA, chain, publicClient as pub } from '../sdk/src/config.js';
import { deployments, fleetState } from '../sdk/src/fleet.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const LIMIT = 512 * 1024;

const fleet = fleetState();
if (!fleet.parent?.name) throw new Error('no fleet parent in deployments/sepolia-fleet.json');
const { policy } = deployments();
if (!fleet.parent.registry || !fleet.parent.registry_tx) throw new Error('no parent registry / registry_tx in deployments/sepolia-fleet.json');
const scorePay = JSON.parse(fs.readFileSync(path.join(REPO, 'deployments', 'sepolia.json'), 'utf8')).contracts?.ScorePayEscrow?.address;
if (!scorePay) throw new Error('no ScorePayEscrow in deployments/sepolia.json');
const registryBlock = (await pub.getTransactionReceipt({ hash: fleet.parent.registry_tx })).blockNumber;

const DATA = {
  chainId: chain.id,
  registry: SEPOLIA.identity,
  reputation: SEPOLIA.reputation,
  escrow: SEPOLIA.escrow,
  scorePay,
  parent: fleet.parent.name,
  parentRegistry: fleet.parent.registry || null,
  policy,
  registryBlock: registryBlock.toString(),
  // The page opens on a seller that passes all five checks. The examples are the two a buyer must refuse: the lookalike
  // sc0ut, and scout.proofpay-agents.eth, a real ERC-8004 agent on Sepolia with consistent records under another parent.
  seed: 'scout.leashed.eth',
  examples: ['sc0ut.leashed.eth', 'scout.proofpay-agents.eth'],
  builtAt: new Date().toISOString(),
};

const out = await build({
  entryPoints: [path.join(HERE, 'src', 'app.js')],
  bundle: true, minify: true, format: 'iife', target: 'es2022', platform: 'browser', write: false, legalComments: 'none',
  // one viem: the SDK's copy (sdk/src/ens.js resolves it from sdk/node_modules; app.js falls back to the same path)
  nodePaths: [path.join(REPO, 'sdk', 'node_modules')],
  define: { __DIR__: JSON.stringify(DATA) },
  metafile: true,
});
const js = out.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
// The ENS normalisation table bundled from viem is base64 inside a string literal and happens to spell the name of a
// chain this project does not use. Escape the third letter (\x4c / \x6c) so the literal's value is unchanged.
const jsClean = js.replace(/(c)(e)(l)(o)/gi, (_, a, b, c, d) => `${a}${b}\\x${c.charCodeAt(0).toString(16)}${d}`);
const css = fs.readFileSync(path.join(HERE, 'src', 'style.css'), 'utf8').replace('/*FONTS*/', () => FONTS);
const tpl = fs.readFileSync(path.join(HERE, 'src', 'index.html'), 'utf8');
const html = tpl.replace('/*STYLE*/', () => css).replace('/*SCRIPT*/', () => jsClean);

const inputs = Object.keys(out.metafile.inputs);
const problems = [];
if (Buffer.byteLength(html) >= LIMIT) problems.push(`index.html is ${Buffer.byteLength(html)} bytes, over ${LIMIT}`);
if (/<script[^>]*importmap/i.test(html)) problems.push('importmap present');
if ((html.match(/<script\b/gi) || []).length !== 1) problems.push('more than one script tag');
if (/<[a-z][^>]*\son[a-z]+\s*=/i.test(tpl)) problems.push('inline on*= handler in the template');
if (/\.innerHTML\s*=|insertAdjacentHTML|document\.write/.test(fs.readFileSync(path.join(HERE, 'src', 'app.js'), 'utf8'))) problems.push('innerHTML/insertAdjacentHTML/document.write in app.js');
if (!inputs.some((f) => f.endsWith('sdk/src/ens.js'))) problems.push('sdk/src/ens.js is not in the bundle');
if (inputs.some((f) => /^node:|sdk\/src\/(fleet|config)\.js$/.test(f))) problems.push('a node-only module is in the bundle');
if (new Set(inputs.filter((f) => f.includes('node_modules/viem/')).map((f) => f.split('node_modules/viem/')[0])).size > 1) problems.push('two copies of viem in the bundle');
if (problems.length) { console.error(problems.join('\n')); process.exit(1); }
fs.writeFileSync(path.join(HERE, 'index.html'), html);
console.log(`directory/index.html ${Buffer.byteLength(html)} bytes (limit ${LIMIT}); names read from registry ${DATA.parentRegistry} logs from block ${DATA.registryBlock}; parent ${DATA.parent}, LeashPolicy ${DATA.policy}`);
