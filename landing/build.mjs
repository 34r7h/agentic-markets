// Builds the LEASH landing page into one self-contained index.html: one inline script and one inline style, both
// pinned by hash in the CSP, fonts inlined as data URIs, network only to the Sepolia RPC. The buyer's cap calls are
// encoded here from deployments/, so the page never needs an ABI library. No key is read.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { transform } from 'esbuild';
import { encodeFunctionData } from 'viem';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const LIMIT = 512 * 1024;

const dep = JSON.parse(fs.readFileSync(path.join(REPO, 'deployments', 'sepolia.json'), 'utf8'));
const fleet = JSON.parse(fs.readFileSync(path.join(REPO, 'deployments', 'sepolia-fleet.json'), 'utf8'));
const buyer = fleet.agents.buyer;
const scout = fleet.agents.scout;
const policy = dep.contracts.LeashPolicy;
const call = (name) => ({ to: policy.address, data: encodeFunctionData({ abi: policy.abi, functionName: name, args: [buyer.account, buyer.token] }) });

const DATA = {
  rpc: process.env.LEASH_RPC || 'https://rpc.sepolia.ethpandaops.io',
  payer: buyer.name,
  payee: scout.name,
  capWei: String(process.env.LEASH_CAP_WEI || '100000000000000'),
  calls: { cap: call('dailyCap'), spent: call('spentToday') },
};

const font = (pkg, file) => fs.readFileSync(path.join(HERE, 'node_modules', pkg, 'files', file)).toString('base64');
const FONTS = [
  `@font-face{font-family:"Archivo";font-style:normal;font-display:swap;font-weight:100 900;font-stretch:62% 125%;src:url(data:font/woff2;base64,${font('@fontsource-variable/archivo', 'archivo-latin-wdth-normal.woff2')}) format("woff2-variations")}`,
  `@font-face{font-family:"JetBrains Mono";font-style:normal;font-display:swap;font-weight:400;src:url(data:font/woff2;base64,${font('@fontsource/jetbrains-mono', 'jetbrains-mono-latin-400-normal.woff2')}) format("woff2")}`,
].join('\n');

const src = fs.readFileSync(path.join(HERE, 'src', 'app.js'), 'utf8');
const js = (await transform(src, { minify: true, target: 'es2022', format: 'iife', legalComments: 'none', define: { __LANDING__: JSON.stringify(DATA) } })).code
  .replace(/<\/script/gi, '<\\/script');
const css = (await transform(fs.readFileSync(path.join(HERE, 'src', 'style.css'), 'utf8').replace('/*FONTS*/', () => FONTS), { loader: 'css', minify: true })).code;
const tpl = fs.readFileSync(path.join(HERE, 'src', 'index.html'), 'utf8');
const sha = (t) => `'sha256-${crypto.createHash('sha256').update(t).digest('base64')}'`;
const csp = [
  "default-src 'none'", `script-src ${sha(js)}`, `style-src ${sha(css)}`, 'font-src data:', 'img-src data:',
  `connect-src ${new URL(DATA.rpc).origin}`, "base-uri 'none'", "form-action 'self'",
].join('; ');
const html = tpl.replace('/*CSP*/', () => csp).replace('/*STYLE*/', () => css).replace('/*SCRIPT*/', () => js);

const problems = [];
if (Buffer.byteLength(html) >= LIMIT) problems.push(`index.html is ${Buffer.byteLength(html)} bytes, over ${LIMIT}`);
if ((html.match(/<script\b/gi) || []).length !== 1) problems.push('more than one script tag');
if (/\sstyle\s*=/i.test(tpl)) problems.push('style attribute in the template (blocked by the CSP)');
if (/<[a-z][^>]*\son[a-z]+\s*=/i.test(tpl)) problems.push('inline on*= handler in the template');
if (/\.innerHTML\s*=|insertAdjacentHTML|document\.write/.test(src)) problems.push('innerHTML/insertAdjacentHTML/document.write in app.js');
if (problems.length) { console.error(problems.join('\n')); process.exit(1); }
fs.writeFileSync(path.join(HERE, 'index.html'), html);
console.log(`landing/index.html ${Buffer.byteLength(html)} bytes (limit ${LIMIT}), payer ${DATA.payer}, rpc ${DATA.rpc}`);
