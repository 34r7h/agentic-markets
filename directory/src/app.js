// Leashed Exchange sellers. Each agent's records and its five payer checks are read live from Sepolia by the SDK's own
// resolveAgentName (sdk/src/ens.js), anchored as fleet.js resolveAgent anchors it: the fleet parent and the deployed
// LeashPolicy, both baked from deployments/ at build time. The page only reads; it holds no key and sends nothing.
//   ?rpc=<url>    read through another Sepolia RPC only (by default a public RPC, then two more if it limits or fails)
//   ?name=<name>  the name the lookup form checks first
import { createPublicClient, erc20Abi, fallback, formatUnits, http } from 'viem';
import { sepolia } from 'viem/chains';
import { agentRegistrationKey, listSubnames, resolveAgentName } from '../../sdk/src/ens.js';

const D = __DIR__;
const q = new URLSearchParams(location.search);
const RPC = (() => {
  const r = q.get('rpc');
  return r && /^https?:\/\//i.test(r) ? r : 'https://rpc.sepolia.ethpandaops.io';
})();
const SCAN = 'https://sepolia.etherscan.io';
const ENS_APP = 'https://sepolia.app.ens.domains';
const FALLBACK = ['https://ethereum-sepolia-rpc.publicnode.com', 'https://sepolia.gateway.tenderly.co'];
const rpcT = (u) => http(u, { retryCount: 3, retryDelay: 400 });
const client = createPublicClient({ chain: sepolia, transport: q.get('rpc') ? rpcT(RPC) : fallback([RPC, ...FALLBACK].map(rpcT)) });
// The fleet is whatever the parent registry says is live now: its LabelRegistered logs, each label kept while its
// resolver is set. Nothing else lists the names.
const NAMES = listSubnames(client, { parent: D.parent, registry: D.parentRegistry, fromBlock: D.registryBlock });

// ---------- DOM ----------
function h(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat(Infinity)) if (c != null && c !== false) e.append(c instanceof Node ? c : String(c));
  return e;
}
const $ = (id) => document.getElementById(id);
const mount = (id, ...nodes) => $(id).replaceChildren(...nodes.flat(Infinity));
const ext = { target: '_blank', rel: 'noopener' };
const addrLink = (a) => (a ? h('a', { class: 'hash', href: `${SCAN}/address/${a}`, ...ext, text: a }) : h('span', { class: 'none', text: 'none' }));
const nameLink = (n) => h('a', { href: `${ENS_APP}/${encodeURIComponent(n)}`, ...ext, text: n });
const none = (t = 'none') => h('span', { class: 'none', text: t });
const host = (u) => { try { return new URL(u).host; } catch { return u; } };
const SVG = 'http://www.w3.org/2000/svg';
// the score cell the board uses: the figure, then a square 0-100 bar; red under 50
const scoreCell = (score) => h('span', { class: `sc ${score < 50 ? 'lo' : ''}` }, h('b', { class: 'n', text: String(score) }),
  h('span', { class: 'bar', role: 'img', 'aria-label': `average ${score} of 100`, style: `--s:${Math.max(0, Math.min(100, score))}` }));
function mark(ok) {
  const s = document.createElementNS(SVG, 'svg');
  s.setAttribute('viewBox', '0 0 16 16');
  s.setAttribute('aria-hidden', 'true');
  s.setAttribute('class', 'tick');
  const p = document.createElementNS(SVG, 'path');
  p.setAttribute('d', ok ? 'M3 8.5 6.5 12 13 4.5' : 'M4 4l8 8M12 4l-8 8');
  s.append(p);
  return s;
}

// ---------- the five checks: labels for what resolveAgentName already decided ----------
const CHECKS = [
  { key: 'declared', label: 'In the fleet', says: `A direct subname of ${D.parent}, and its agent-context names an agent on the ERC-8004 registry.`, match: /subname|fleet parent|agent-context/ },
  { key: 'ensip25', label: 'ENSIP-25 attestation', says: 'The name\'s agent-registration record for that agent is "1".', match: /ENSIP-25/ },
  { key: 'registrationFile', label: 'Registration file', says: "The agent's ERC-8004 registration file lists this name as its ENS service.", match: /registration file|registry read/ },
  { key: 'payee', label: 'Payee', says: "The name's address is the agent's payee: its agentWallet, else the identity's owner.", match: /name's address 0x|no ETH address/ },
  { key: 'consent', label: 'Owner consent', says: "leash.consent is signed by the account's owner, and the listing's policy records match the deployed LeashPolicy on chain.", match: /leash\.|LeashPolicy|Bloxchain/ },
];
// consent is matched first, so "the name's address is not a Bloxchain account" lands under consent, not payee
const MATCH_ORDER = [CHECKS[4], ...CHECKS.slice(0, 4)];

/** Sorts the SDK's problems under the check each one explains. A problem that names no check stays general. */
function reasons(r) {
  const by = Object.fromEntries(CHECKS.map((c) => [c.key, []]));
  const other = [];
  for (const p of r.problems) {
    const c = MATCH_ORDER.find((x) => x.match.test(p));
    if (c && !/^unresolvable/.test(p)) by[c.key].push(p);
    else other.push(p);
  }
  return { by, other };
}

// ---------- reads ----------
const tokenMeta = new Map();
function token(addr) {
  if (!tokenMeta.has(addr)) {
    tokenMeta.set(addr, Promise.all([
      client.readContract({ address: addr, abi: erc20Abi, functionName: 'symbol' }),
      client.readContract({ address: addr, abi: erc20Abi, functionName: 'decimals' }),
    ]).then(([symbol, decimals]) => ({ symbol, decimals })).catch(() => null));
  }
  return tokenMeta.get(addr);
}

const checked = new Map();
/** One read per name per page load: the hire ranking and the cards share it. */
function checkOnce(name) {
  if (!checked.has(name)) checked.set(name, check(name).catch((e) => { checked.delete(name); throw e; }));
  return checked.get(name);
}

/** The SDK's five checks for `name`, plus the raw record values the page shows beside them. */
async function check(name) {
  const resolve = () => resolveAgentName({ client, name, chainId: D.chainId, registry: D.registry, parent: D.parent, policy: D.policy });
  let r = await resolve();
  // A failed read is not a failed check: the SDK refuses on it (a payer must), so the page reads once more before it says so.
  for (let i = 0; i < 2 && r.problems.some((p) => /unreadable|unresolvable: (?!Invalid)/.test(p)); i++) {
    await new Promise((ok) => setTimeout(ok, 1200 * (i + 1)));
    r = await resolve();
  }
  const text = (key) => client.getEnsText({ name: r.name, key }).catch(() => null);
  const ensip25Key = r.agentId !== null ? agentRegistrationKey(D.chainId, D.registry, r.agentId) : null;
  const [ensip25, consent, tok] = await Promise.all([
    ensip25Key ? text(ensip25Key) : null,
    r.name && !r.problems.some((p) => p.startsWith('unresolvable')) ? text('leash.consent') : null,
    r.leash.token ? token(r.leash.token) : null,
  ]);
  return { r, ensip25Key, ensip25, consent, tok };
}

// ---------- rendering ----------
const fmtUnits = (v, tok) => (tok ? `${formatUnits(v, tok.decimals)} ${tok.symbol}` : String(v));
function amount(v, tok) {
  if (v === null || v === undefined) return none();
  return h('span', {}, h('span', { class: 'mono', text: fmtUnits(v, tok) }), tok ? h('span', { class: 'sub mono', text: ` ${v} units` }) : null);
}

function row(label, ...value) {
  return [h('dt', { text: label }), h('dd', {}, ...value)];
}

function records({ r, ensip25Key, ensip25, consent, tok }) {
  const ensService = (Array.isArray(r.registration?.services) ? r.registration.services : [])
    .filter((s) => String(s?.name).toUpperCase() === 'ENS').map((s) => String(s.endpoint));
  const capsDiffer = r.leash.cap !== null && r.leash.capOnChain !== null && r.leash.cap !== r.leash.capOnChain;
  const ctx = r.context ? JSON.stringify(r.context, null, 2) : null;
  return h('div', { class: 'records' },
    h('h4', { text: 'ENS and ERC-8004' }),
    h('dl', { class: 'facts' },
      row('Address (addr)', addrLink(r.address)),
      row('agent-endpoint[web] (ENSIP-26)', r.endpoints.web ? h('a', { class: 'hash', href: r.endpoints.web, ...ext, text: r.endpoints.web }) : none('not set')),
      row('agent-endpoint[mcp] (ENSIP-26)', r.endpoints.mcp ? h('span', { class: 'hash', text: r.endpoints.mcp }) : none('not set')),
      row('agent-context (ENSIP-26)', ctx
        ? h('details', { class: 'ctx' }, h('summary', { text: `${r.context.type || 'JSON'}, ${r.context.registrations?.length ?? 0} registration(s)` }), h('pre', { text: ctx }))
        : none('not set')),
      row('agent-registration (ENSIP-25)', ensip25Key
        ? h('span', {}, h('span', { class: 'hash key', text: ensip25Key }), ' = ', ensip25 === null ? none('not set') : h('span', { class: 'mono', text: JSON.stringify(ensip25) }))
        : none('no agent declared')),
      row('ERC-8004 agent', r.agentId !== null
        ? h('span', {}, h('a', { class: 'mono', href: `${SCAN}/nft/${D.registry}/${r.agentId}`, ...ext, text: `#${r.agentId}` }), ' on ', h('a', { class: 'mono', href: `${SCAN}/address/${D.registry}`, ...ext, text: 'IdentityRegistry' }))
        : none()),
      row('Registration file ENS service', ensService.length ? ensService.map((n, i) => [i ? ', ' : '', h('span', { class: 'mono', text: n })]) : none(r.registration ? 'none listed' : 'not read')),
      row('Payee', addrLink(r.payee)),
      row('Identity owner', addrLink(r.identityOwner)),
    ),
    h('h4', { text: 'Listing and spending policy' }),
    h('dl', { class: 'facts' },
      row('leash.service', r.service ? h('span', { text: r.service }) : none('not set')),
      row('leash.price', r.price ? h('span', { class: 'mono', text: r.price }) : none('not set')),
      row('leash.policy', r.leash.policy ? addrLink(r.leash.policy) : none('not set')),
      row('leash.token', r.leash.token ? h('span', {}, addrLink(r.leash.token), tok ? h('span', { class: 'sub', text: ` ${tok.symbol}` }) : null) : none('not set')),
      row('leash.consent', consent ? h('span', { class: 'hash key', text: consent }) : none('not set'),
        capsDiffer ? h('span', { class: 'diff', text: ' policy records differ from the chain' }) : null),
      row('Account owner', addrLink(r.leash.owner)),
    ),
  );
}

function checksList(r) {
  const { by, other } = reasons(r);
  const noAgent = r.agentId === null;
  return h('div', { class: 'checks' },
    h('h4', { text: 'Payer checks' }),
    h('ol', { class: 'checklist' }, CHECKS.map((c) => {
      const ok = r.checks[c.key];
      let why = by[c.key];
      if (!ok && !why.length) why = [noAgent && c.key !== 'declared' ? 'Not run: the name declares no agent on the registry.' : 'Failed with no reason given.'];
      return h('li', { class: ok ? 'pass' : 'fail' },
        h('span', { class: 'state' }, mark(ok), h('span', { text: ok ? 'Pass' : 'Fail' })),
        h('div', { class: 'what' },
          h('b', { text: c.label }),
          h('p', { class: 'says', text: c.says }),
          ok ? null : h('ul', { class: 'why' }, why.map((p) => h('li', { text: p })))));
    })),
    other.length ? h('div', { class: 'other' }, h('p', { text: 'Other problems' }), h('ul', { class: 'why' }, other.map((p) => h('li', { text: p })))) : null,
  );
}

function verdict(r) {
  const n = Object.values(r.checks).filter(Boolean).length;
  return h('p', { class: `verdict ${r.verified ? 'pass' : 'fail'}` }, mark(r.verified),
    h('span', { text: r.verified ? `Verified, ${n} of 5 checks pass` : `Refused, ${n} of 5 checks pass` }));
}

function card(res, { headingLevel = 'h3' } = {}) {
  const { r } = res;
  return h('article', { class: 'agent', 'data-name': r.name, 'data-verified': String(r.verified), 'data-pass': String(Object.values(r.checks).filter(Boolean).length) },
    h('header', {},
      h(headingLevel, {}, nameLink(r.name)),
      verdict(r)),
    h('div', { class: 'body' }, checksList(r), records(res)));
}

function failure(name, e) {
  return h('article', { class: 'agent' }, h('header', {}, h('h3', { text: name })),
    h('p', { class: 'error', text: `Could not read Sepolia through ${host(RPC)}: ${e?.shortMessage || e?.message || e}` }));
}

// ---------- page ----------
function intro() {
  mount('lede', `Who your agent can pay. Before it pays a name under ${D.parent}, the buyer runs five checks on chain, and a name that fails one is never paid. Read live from ENS and ERC-8004 on Sepolia.`);
  mount('anchors',
    row('Fleet parent', nameLink(D.parent), D.parentRegistry ? h('span', { class: 'sub' }, ' registry ', addrLink(D.parentRegistry)) : null),
    row('LeashPolicy', addrLink(D.policy)),
    row('ERC-8004 IdentityRegistry', addrLink(D.registry)));
  mount('source', `Reading the names registered under ${D.parent} from Sepolia…`);
  NAMES.then((list) => mount('source',
    `Names listed: the ${list.length} live name${list.length === 1 ? '' : 's'} under ${D.parent}, read from the `,
    h('a', { href: `${SCAN}/address/${D.parentRegistry}#events`, ...ext, text: 'registry\u2019s LabelRegistered events' }),
    ` since block ${Number(D.registryBlock).toLocaleString('en-US')}, each kept while its resolver is set (a pruned name is unregistered and drops out). `,
    `Records, addresses and checks: read live through ${host(RPC)}`, q.get('rpc') ? ' (set by ?rpc=)' : '', '.'),
  (e) => mount('source', h('span', { class: 'error', text: `Could not list the names under ${D.parent} through ${host(RPC)}: ${e?.shortMessage || e?.message || e}` })));
  mount('links',
    h('a', { href: 'https://github.com/34r7h/agentic-markets', ...ext, text: 'Source' }),
    h('a', { href: 'https://docs.ens.domains/ensip/25', ...ext, text: 'ENSIP-25' }),
    h('a', { href: 'https://docs.ens.domains/ensip/26', ...ext, text: 'ENSIP-26' }),
    h('a', { href: 'https://eips.ethereum.org/EIPS/eip-8004', ...ext, text: 'ERC-8004' }));
}

async function fleet() {
  const names = await NAMES.then((l) => l.map((x) => x.name), () => null);
  if (!names) return mount('fleet', h('p', { class: 'error', text: `The registry under ${D.parent} could not be read through ${host(RPC)}.` }));
  if (!names.length) return mount('fleet', h('p', { class: 'empty', text: `No live names under ${D.parent}.` }));
  const cards = await Promise.all(names.map((n) => checkOnce(n).then((res) => card(res)).catch((e) => failure(n, e))));
  mount('fleet', cards);
}

// ---------- hire: the ranking a payer makes before it pays ----------
// Verified names first, ranked by the ERC-8004 reputation the escrow wrote (average, then jobs); a name that fails any
// check is never paid, whatever its reputation. Reputation is read from the ReputationRegistry, filtered to the two
// escrows that write it: ProofPayEscrow and the exchange's ScorePayEscrow, whose release writes the checker's score.
const repAbi = [{ type: 'function', name: 'getSummary', stateMutability: 'view',
  inputs: [{ type: 'uint256' }, { type: 'address[]' }, { type: 'string' }, { type: 'string' }],
  outputs: [{ type: 'uint64' }, { type: 'int128' }, { type: 'uint8' }] }];
async function reputation(agentId) {
  if (agentId === null || agentId === undefined) return null;
  const [count, value, dec] = await client.readContract({ address: D.reputation, abi: repAbi, functionName: 'getSummary', args: [BigInt(agentId), [D.escrow, D.scorePay], 'proofpay', ''] });
  return { count: Number(count), average: count ? Number(value) / 10 ** dec : 0 };
}

function repText(rep) {
  if (rep === null) return 'no agent on the registry';
  if (rep === undefined) return 'reputation unreadable';
  if (!rep.count) return 'no scored jobs yet';
  return `${rep.average.toLocaleString('en-US', { maximumFractionDigits: 1 })}/100 over ${rep.count} scored job${rep.count === 1 ? '' : 's'}`;
}

async function hire() {
  const fleetNames = await NAMES.then((l) => l.map((x) => x.name), () => []);
  const names = [...new Set([...fleetNames, ...D.examples.filter((n) => n !== D.parent), D.seed])];
  mount('hire-lede', `The checks decide who can be paid at all. Among the names that pass, the cheapest point of reputation goes first, as the auction awards it. Nothing is paid from this page.`);
  const rows = await Promise.all(names.map(async (n) => {
    try {
      const res = await checkOnce(n);
      const rep = await reputation(res.r.agentId).catch(() => undefined);
      return { n, r: res.r, rep, pass: Object.values(res.r.checks).filter(Boolean).length };
    } catch (e) { return { n, err: e }; }
  }));
  // the market's one ranking rule (sdk market.js costPerPoint): price over reputation, an unrated name counted as 50
  const priceOf = (x) => { const v = parseFloat(String(x.r?.price || '')); return Number.isFinite(v) ? v : Infinity; };
  const perPoint = (x) => priceOf(x) / Math.max(x.rep?.count ? x.rep.average : 50, 1);
  rows.sort((a, b) => (b.r?.verified ? 1 : 0) - (a.r?.verified ? 1 : 0)
    || (a.r?.verified ? perPoint(a) - perPoint(b) || priceOf(a) - priceOf(b) : (b.pass ?? -1) - (a.pass ?? -1)));
  let rank = 0;
  mount('hire', rows.map((x) => {
    if (x.err) return h('li', { class: 'hire-row fail' }, h('span', { class: 'sc' }, h('span', { class: 'state', text: 'unread' })), h('b', { class: 'who', text: x.n }), h('span', { class: 'error', text: `unreadable through ${host(RPC)}` }));
    const ok = x.r.verified;
    const avg = x.rep?.count ? Math.round(x.rep.average) : null;
    return h('li', { class: `hire-row ${ok ? 'pass' : 'fail'}`, 'data-name': x.n },
      avg !== null && ok ? scoreCell(avg) : h('span', { class: 'sc' }, h('span', { class: 'state', text: ok ? 'unrated' : 'refused' })),
      h('span', { class: 'who' }, h('span', { class: 'rank', text: ok ? `${++rank}.` : '' }), nameLink(x.n),
        x.r.service ? h('span', { class: 'sub', text: x.r.service }) : null),
      h('span', { class: 'checks-n' }, mark(ok), h('span', { text: `${x.pass} of 5 checks` })),
      h('span', { class: 'rep' }, ok ? [h('b', { text: x.r.price || 'no ask' }), h('span', { class: 'sub', text: `${x.rep?.count ? `${x.rep.count} scored job${x.rep.count === 1 ? '' : 's'}` : repText(x.rep)}${Number.isFinite(perPoint(x)) ? `, ${perPoint(x).toPrecision(2)} USDC a point` : ''}` })] : h('span', { class: 'sub', text: 'never paid' })),
      h('span', { class: 'call', text: ok ? (rank === 1 ? 'Hired first' : 'Next in line') : 'Refused' }));
  }));
}

let seq = 0;
async function lookup(name) {
  const n = String(name || '').trim();
  if (!n) return;
  const mine = ++seq;
  $('name').value = n;
  const u = new URL(location.href);
  u.searchParams.set('name', n);
  history.replaceState(null, '', u);
  mount('result', h('p', { class: 'empty', text: `Checking ${n}…` }));
  const node = await checkOnce(n).then((res) => card(res)).catch((e) => failure(n, e));
  if (mine === seq) mount('result', node);
}

function form() {
  $('lookup').addEventListener('submit', (e) => { e.preventDefault(); lookup($('name').value); });
  mount('examples', 'Also try ', D.examples.map((n, i) => [i ? ' or ' : '', h('button', { type: 'button', class: 'link', onclick: () => lookup(n), text: n })]), '.');
}

async function block() {
  try {
    const b = await client.getBlockNumber();
    mount('block', h('a', { href: `${SCAN}/block/${b}`, ...ext, text: `block ${b.toLocaleString('en-US')}` }));
  } catch (e) {
    mount('block', h('span', { class: 'error', text: `unreachable through ${host(RPC)}` }));
  }
}

intro();
form();
block();
hire();
fleet();
lookup(q.get('name') || D.seed);
