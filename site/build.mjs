// Builds the Leashed Exchange landing (the site root) into one self-contained index.html: one inline script and one
// inline style, both pinned by hash in the CSP, fonts inlined, network only to the Sepolia RPC. Every settled job on
// the page is read from ScorePayEscrow's Released events at build time, and the page re-reads them live.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { transform } from 'esbuild';
import { createPublicClient, http, parseAbiItem, formatUnits, keccak256, toHex } from 'viem';
import { sepolia } from 'viem/chains';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const OUT = process.argv[2] || path.join(HERE, 'index.html');
const LIMIT = 512 * 1024;
const RPC = process.env.SEPOLIA_RPC || 'https://rpc.sepolia.ethpandaops.io';
const RPCS = [RPC, 'https://ethereum-sepolia-rpc.publicnode.com', 'https://sepolia.gateway.tenderly.co'];

const dep = JSON.parse(fs.readFileSync(path.join(REPO, 'deployments', 'sepolia.json'), 'utf8'));
const fleet = JSON.parse(fs.readFileSync(path.join(REPO, 'deployments', 'sepolia-fleet.json'), 'utf8'));
const esc = dep.contracts.ScorePayEscrow;
const names = Object.fromEntries(Object.values(fleet.agents).filter((a) => a.agentId).map((a) => [String(a.agentId), a.name]));

const pub = createPublicClient({ chain: sepolia, transport: http(RPC) });
const released = parseAbiItem('event Released(bytes32 indexed escrowId, uint256 indexed agentId, address indexed payee, uint256 paid, uint256 refunded, bytes32 resultHash, uint8 score)');
const logs = await pub.getLogs({ address: esc.address, event: released, fromBlock: BigInt(esc.block), toBlock: 'latest' });
const jobs = [];
for (const l of logs) {
  const b = await pub.getBlock({ blockNumber: l.blockNumber });
  jobs.push({
    tx: l.transactionHash, block: Number(l.blockNumber), at: Number(b.timestamp), agentId: String(l.args.agentId),
    seller: names[String(l.args.agentId)] || `agent ${l.args.agentId}`, score: l.args.score,
    paid: formatUnits(l.args.paid, 6), refunded: formatUnits(l.args.refunded, 6), amount: formatUnits(l.args.paid + l.args.refunded, 6),
  });
}
jobs.reverse();
const hero = jobs.find((j) => j.score > 0 && j.score < 100);
if (!hero) { console.error('no partial-score release on chain yet: the hero needs one'); process.exit(1); }

// The Released topic is passed in so the page can filter logs without an ABI library.
const fire = fs.readFileSync(path.join(REPO, 'deployments/sepolia-evolve.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).at(-1);
const fired = Object.values(fleet.agents).filter((a) => a.agentId && a.prunedAt).map((a) => String(a.agentId));
const zeroJob = jobs.find((j) => j.tx === fire.fired.lastJob.releaseTx);
const TX = (h) => `https://sepolia.etherscan.io/tx/${h}`;
const DATA = { rpc: RPCS, escrow: esc.address, fromBlock: esc.block, names, fired, jobs, topic: keccak256(toHex('Released(bytes32,uint256,address,uint256,uint256,bytes32,uint8)')) };
const why = Object.fromEntries(fs.readFileSync(path.join(REPO, 'deployments', 'sepolia-scorepay.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).map((r) => [r.releaseTx.toLowerCase(), r]));

const font = (pkg, file) => fs.readFileSync(path.join(HERE, 'node_modules', pkg, 'files', file)).toString('base64');
const FONTS = [
  `@font-face{font-family:"Archivo";font-style:normal;font-display:swap;font-weight:100 900;font-stretch:62% 125%;src:url(data:font/woff2;base64,${font('@fontsource-variable/archivo', 'archivo-latin-wdth-normal.woff2')}) format("woff2-variations")}`,
  `@font-face{font-family:"JetBrains Mono";font-style:normal;font-display:swap;font-weight:400;src:url(data:font/woff2;base64,${font('@fontsource/jetbrains-mono', 'jetbrains-mono-latin-400-normal.woff2')}) format("woff2")}`,
].join('\n');

const tx = (h) => `https://sepolia.etherscan.io/tx/${h}`;
const fill = (t) => t
  .replaceAll('{{FIRE_OLD}}', fire.fired.name).replaceAll('{{FIRE_AGE}}', fire.fired.lastJob.reasons[0].replace(/^attestation is /, '')).replaceAll('{{FIRE_ZERO_URL}}', TX(fire.fired.lastJob.releaseTx)).replaceAll('{{FIRE_AMOUNT}}', zeroJob ? zeroJob.amount : '0.1').replaceAll('{{FIRE_AVG}}', String(fire.fired.average)).replaceAll('{{FIRE_UNREG_URL}}', TX(fire.fired.unregisterTx)).replaceAll('{{FIRE_REVOKE_URL}}', TX(fire.fired.roleRevokedTx)).replaceAll('{{FIRE_CLEAR_URL}}', TX(fire.fired.clearTx)).replaceAll('{{FIRE_JOBS}}', String(fire.fired.jobs)).replaceAll('{{FIRE_NEW}}', fire.replacement.name).replaceAll('{{FIRE_REG_URL}}', TX(fire.replacement.subnameTx)).replaceAll('{{FIRE_FIRST_URL}}', TX(fire.replacement.firstJob.releaseTx)).replaceAll('{{FIRE_FIRST_SCORE}}', String(fire.replacement.firstJob.score))
  .replaceAll('{{HERO_SELLER}}', hero.seller).replaceAll('{{HERO_AMOUNT}}', hero.amount).replaceAll('{{HERO_SCORE}}', String(hero.score))
  .replaceAll('{{HERO_PAID}}', hero.paid).replaceAll('{{HERO_REFUNDED}}', hero.refunded).replaceAll('{{HERO_TX}}', tx(hero.tx))
  .replaceAll('{{HERO_WHY}}', (why[hero.tx.toLowerCase()]?.reasons || []).join('; ') || 'the check found a gap')
  .replaceAll('{{HERO_JOB}}', why[hero.tx.toLowerCase()]?.job?.title || 'a signed answer')
  .replaceAll('{{HERO_SPLIT}}', String(hero.score))
  .replaceAll('{{HERO_TX_SHORT}}', `${hero.tx.slice(0, 10)}…`)
  .replaceAll('{{ESCROW}}', esc.address).replaceAll('{{ESCROW_URL}}', `https://sepolia.etherscan.io/address/${esc.address}#code`)
  .replaceAll('{{JOBS}}', String(jobs.length));

const src = fs.readFileSync(path.join(HERE, 'src', 'app.js'), 'utf8');
const js = (await transform(src, { minify: true, target: 'es2022', format: 'iife', legalComments: 'none', define: { __SITE__: JSON.stringify(DATA) } })).code.replace(/<\/script/gi, '<\\/script');
const css = (await transform(fs.readFileSync(path.join(HERE, 'src', 'style.css'), 'utf8').replace('/*FONTS*/', () => FONTS), { loader: 'css', minify: true })).code;
const tpl = fill(fs.readFileSync(path.join(HERE, 'src', 'index.html'), 'utf8'));
const sha = (t) => `'sha256-${crypto.createHash('sha256').update(t).digest('base64')}'`;
const csp = ["default-src 'none'", `script-src ${sha(js)}`, `style-src ${sha(css)}`, 'font-src data:', 'img-src data:', `connect-src ${RPCS.map((u) => new URL(u).origin).join(' ')}`, "base-uri 'none'", "form-action 'none'"].join('; ');
const html = tpl.replace('/*CSP*/', () => csp).replace('/*STYLE*/', () => css).replace('/*SCRIPT*/', () => js);

const problems = [];
if (Buffer.byteLength(html) >= LIMIT) problems.push(`index.html is ${Buffer.byteLength(html)} bytes, over ${LIMIT}`);
if ((html.match(/<script\b/gi) || []).length !== 1) problems.push('more than one script tag');
if (/\sstyle\s*=/i.test(tpl)) problems.push('style attribute in the template (blocked by the CSP)');
if (/<[a-z][^>]*\son[a-z]+\s*=/i.test(tpl)) problems.push('inline on*= handler in the template');
if (/\.innerHTML\s*=|insertAdjacentHTML|document\.write/.test(src)) problems.push('innerHTML in app.js');
if (/\{\{[A-Z_]+\}\}/.test(html)) problems.push(`unfilled ${html.match(/\{\{[A-Z_]+\}\}/)[0]}`);
if (/cap it can|daily cap|guardrail|spends alone/i.test(html)) problems.push('cap language on the page');
if (problems.length) { console.error(problems.join('\n')); process.exit(1); }
fs.writeFileSync(OUT, html);
console.log(`${OUT} ${Buffer.byteLength(html)} bytes, ${jobs.length} releases, hero ${hero.seller} ${hero.score}`);
