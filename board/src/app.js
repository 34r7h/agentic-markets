// The leashed exchange, read from Sepolia. Every row is an escrow the exchange funded: the escrow's own Funded,
// Released and Refunded events, LeashPolicy's Paid event naming the buyer's account, the seller's live ENS records and
// its ERC-8004 reputation. Names come from leashed.eth's registry logs; a label whose resolver was cleared was fired.
// The auction behind each escrow (the job, every bid, why each loser was out) comes from the public handoff channel
// leashed-exchange, joined to the chain by escrow id; the money and the score always come from the chain.
// The page reads only; it holds no key and sends nothing.
// Every settled job with a published answer carries a Recheck: it re-runs the buyer's check in this browser (recheck.js)
// and says whether the score the escrow wrote is the score the public data supports.
//   ?rpc=<url>        read through another Sepolia RPC only (by default a public RPC, then two more if it limits or fails)
//   ?recheck=all      recheck every row on load
//   ?tamper=<what>    recheck a doctored copy, to watch it get caught: answer (edit the signed price), seller (claim
//                     another seller's name), score (pretend the escrow wrote 39 points less), proof (edit one character
//                     of the published result). Nothing on chain or on the channel changes; the row says it is doctored.
import { createPublicClient, fallback, formatUnits, getAddress, http, parseAbiItem, zeroAddress } from 'viem';
import { sepolia } from 'viem/chains';
import { labelRegisteredEvent, resolveAgentName } from '../../sdk/src/ens.js';
import { recheck, verdict } from './recheck.js';

const D = __BOARD__;
const q = new URLSearchParams(location.search);
const RPC = (() => { const r = q.get('rpc'); return r && /^https?:\/\//i.test(r) ? r : 'https://rpc.sepolia.ethpandaops.io'; })();
const SCAN = 'https://sepolia.etherscan.io';
const ENS_APP = 'https://sepolia.app.ens.domains';
const FALLBACK = ['https://ethereum-sepolia-rpc.publicnode.com', 'https://sepolia.gateway.tenderly.co'];
const rpcT = (u) => http(u, { retryCount: 3, retryDelay: 400 });
const client = createPublicClient({ chain: sepolia, transport: q.get('rpc') ? rpcT(RPC) : fallback([RPC, ...FALLBACK].map(rpcT)) });
const FROM = BigInt(D.fromBlock);
const POLL_MS = 12_000;
const HANDOFF = 'https://handoff.lol';
const CHANNEL = 'leashed-exchange';
const CHANNEL_URL = `${HANDOFF}/api/v1/channels/${CHANNEL}/messages?limit=500`;
const MIRROR = 'https://testnet.mirrornode.hedera.com';
const HASHSCAN = 'https://hashscan.io/testnet';

const EV = {
  funded: parseAbiItem('event Funded(bytes32 indexed escrowId, address indexed requester, uint256 indexed agentId, bytes32 taskId, address token, uint256 amount, address verifier, uint64 deadline)'),
  released: parseAbiItem('event Released(bytes32 indexed escrowId, uint256 indexed agentId, address indexed payee, uint256 amount, bytes32 resultHash, uint8 score)'),
  refunded: parseAbiItem('event Refunded(bytes32 indexed escrowId, address indexed requester, uint256 amount, bytes32 reasonHash)'),
  spReleased: parseAbiItem('event Released(bytes32 indexed escrowId, uint256 indexed agentId, address indexed payee, uint256 paid, uint256 refunded, bytes32 resultHash, uint8 score)'),
  paid: parseAbiItem('event Paid(address indexed account, bytes32 indexed escrowId, uint256 indexed agentId, uint256 spentIn)'),
};
const repAbi = [{ type: 'function', name: 'getSummary', stateMutability: 'view',
  inputs: [{ type: 'uint256' }, { type: 'address[]' }, { type: 'string' }, { type: 'string' }],
  outputs: [{ type: 'uint64' }, { type: 'int128' }, { type: 'uint8' }] }];
const registryAbi = [{ type: 'function', name: 'getResolver', stateMutability: 'view', inputs: [{ type: 'string' }], outputs: [{ type: 'address' }] }];
const erc20 = [
  { type: 'function', name: 'decimals', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint8' }] },
  { type: 'function', name: 'symbol', stateMutability: 'view', inputs: [], outputs: [{ type: 'string' }] },
];

// ---------- DOM ----------
function h(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k === 'style') e.style.cssText = v; // CSSOM, so the page's CSP needs no unsafe-inline
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat(Infinity)) if (c != null && c !== false) e.append(c instanceof Node ? c : String(c));
  return e;
}
const $ = (id) => document.getElementById(id);
const mount = (id, ...nodes) => $(id).replaceChildren(...nodes.flat(Infinity));
const ext = { target: '_blank', rel: 'noopener' };
/** Each ScorePay settlement mirrored to the HCS topic, by its Sepolia release tx: the score a buyer on any chain can read. */
const H = new Map();
async function hcs() {
  let url = `${MIRROR}/api/v1/topics/${D.hcsTopic}/messages?limit=100&order=asc`; let added = false;
  while (url) {
    const r = await fetch(url, { headers: { accept: 'application/json' } });
    if (!r.ok) throw new Error(`mirror ${r.status}`);
    const j = await r.json();
    for (const m of j.messages || []) {
      let d; try { d = JSON.parse(atob(m.message)); } catch { continue; }
      if (d?.app !== 'scorepay' || !d.tx) continue;
      const k = String(d.tx).toLowerCase();
      if (!H.has(k)) { H.set(k, { seq: m.sequence_number, ts: m.consensus_timestamp, result: typeof d.result === 'string' ? d.result : null }); added = true; }
    }
    url = j.links?.next ? `${MIRROR}${j.links.next}` : null;
  }
  return added;
}
const hcsLink = (tx) => { const m = tx && H.get(tx.toLowerCase()); return m ? h('a', { class: 'mono tx hcs', href: `${HASHSCAN}/transaction/${m.ts}`, ...ext, title: `Mirrored to Hedera topic ${D.hcsTopic}, message ${m.seq}: this score is readable from Hedera without our board`, text: `HCS msg ${m.seq}` }) : null; };
const txLink = (hash, label) => h('a', { class: 'mono tx', href: `${SCAN}/tx/${hash}`, ...ext, title: hash, text: label });
const nameLink = (n, cls = '') => h('a', { class: cls, href: `${ENS_APP}/${encodeURIComponent(n)}`, ...ext, text: n });
const short = (x) => `${x.slice(0, 6)}…${x.slice(-4)}`;
const fmt = (n, d = 1) => Number(n).toLocaleString('en-US', { maximumFractionDigits: d });
const fmt3 = (n) => fmt(n, 3);
// red is kept for the exception: a score under the owner's firing line of 50
const tone = (s) => (s < 50 ? 'lo' : '');
function ago(ts) {
  const s = Math.max(0, Math.round(Date.now() / 1000 - ts));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}
// the price as a bar on a 0-100 scale: black is the seller's share, white what went back to the buyer
const bar = (score) => h('span', { class: 'bar', role: 'img', 'aria-label': `score ${score} of 100`, style: `--s:${Math.max(0, Math.min(100, score))}` });
const scoreCell = (score, shown = String(score)) => h('span', { class: `sc ${tone(score)}` }, h('b', { class: 'n', text: shown }), bar(score));

// ---------- chain state ----------
const S = { head: 0n, scanned: FROM - 1n, jobs: new Map(), buyers: new Map(), times: new Map(), tokens: new Map(), names: new Map(), fresh: new Set(), byScore: new Set() };
const byId = new Map(Object.entries(D.agents).map(([id, label]) => [id, label]));
const byAccount = new Map(Object.entries(D.accounts).map(([a, label]) => [getAddress(a), label]));

async function token(addr) {
  if (!S.tokens.has(addr)) {
    S.tokens.set(addr, Promise.all([
      client.readContract({ address: addr, abi: erc20, functionName: 'decimals' }),
      client.readContract({ address: addr, abi: erc20, functionName: 'symbol' }),
    ]).then(([decimals, symbol]) => ({ decimals, symbol }), () => ({ decimals: 6, symbol: 'tokens' })));
  }
  return S.tokens.get(addr);
}
async function stamp(block) {
  const k = block.toString();
  if (!S.times.has(k)) S.times.set(k, client.getBlock({ blockNumber: block }).then((b) => Number(b.timestamp), () => null));
  return S.times.get(k);
}

/** Reads every exchange event in (scanned, head] and folds it into S.jobs. */
async function scan(head) {
  const fromBlock = S.scanned + 1n;
  if (fromBlock > head) return 0;
  const range = { fromBlock, toBlock: head };
  const spRange = { fromBlock: fromBlock > BigInt(D.scorePayBlock) ? fromBlock : BigInt(D.scorePayBlock), toBlock: head };
  const [funded1, released, refunded1, paid, funded2, released2, refunded2] = await Promise.all([
    client.getLogs({ address: D.escrow, event: EV.funded, ...range }),
    client.getLogs({ address: D.escrow, event: EV.released, ...range }),
    client.getLogs({ address: D.escrow, event: EV.refunded, ...range }),
    client.getLogs({ address: D.policy, event: EV.paid, ...range }),
    client.getLogs({ address: D.scorePay, event: EV.funded, ...spRange }),
    client.getLogs({ address: D.scorePay, event: EV.spReleased, ...spRange }),
    client.getLogs({ address: D.scorePay, event: EV.refunded, ...spRange }),
  ]);
  for (const l of paid) S.buyers.set(l.args.escrowId, getAddress(l.args.account));
  // ScorePayEscrow is the exchange's own: every job funded there is ours, and its requester is the buyer
  for (const l of funded2) { S.buyers.set(l.args.escrowId, getAddress(l.args.requester)); S.byScore.add(l.args.escrowId); }
  const funded = [...funded1, ...funded2];
  const refunded = [...refunded1, ...refunded2];
  let added = 0;
  for (const l of funded) {
    if (S.jobs.has(l.args.escrowId)) continue;
    const t = await token(getAddress(l.args.token));
    S.jobs.set(l.args.escrowId, {
      id: l.args.escrowId, token: getAddress(l.args.token), byScore: S.byScore.has(l.args.escrowId), agentId: l.args.agentId.toString(), amount: Number(formatUnits(l.args.amount, t.decimals)), symbol: t.symbol,
      block: l.blockNumber, payTx: l.transactionHash, at: await stamp(l.blockNumber), state: 'working',
    });
    S.fresh.add(l.args.escrowId);
    added += 1;
  }
  for (const l of released) {
    const j = S.jobs.get(l.args.escrowId);
    if (!j) continue;
    Object.assign(j, { state: 'released', score: Number(l.args.score), resultHash: l.args.resultHash, releaseTx: l.transactionHash, releaseBlock: l.blockNumber, settledAt: await stamp(l.blockNumber) });
    S.fresh.add(l.args.escrowId);
  }
  for (const l of released2) {
    const j = S.jobs.get(l.args.escrowId);
    if (!j) continue;
    const t = await token(j.token);
    Object.assign(j, { state: 'released', score: Number(l.args.score), paid: Number(formatUnits(l.args.paid, t.decimals)), refunded: Number(formatUnits(l.args.refunded, t.decimals)), resultHash: l.args.resultHash, releaseTx: l.transactionHash, releaseBlock: l.blockNumber, settledAt: await stamp(l.blockNumber) });
    S.fresh.add(l.args.escrowId);
  }
  for (const l of refunded) {
    const j = S.jobs.get(l.args.escrowId);
    if (!j) continue;
    Object.assign(j, { state: 'refunded', releaseTx: l.transactionHash, settledAt: await stamp(l.blockNumber) });
    S.fresh.add(l.args.escrowId);
  }
  S.scanned = head;
  return added + released.length + released2.length + refunded.length;
}

/** leashed.eth's labels: every one ever registered, live while its resolver is set, fired once it is cleared. */
async function roster() {
  const logs = await client.getLogs({ address: D.parentRegistry, event: labelRegisteredEvent, fromBlock: BigInt(D.registryBlock), toBlock: 'latest' });
  const labels = [...new Set(logs.map((l) => l.args.label))];
  const resolvers = await Promise.all(labels.map((label) => client.readContract({ address: D.parentRegistry, abi: registryAbi, functionName: 'getResolver', args: [label] }).catch(() => null)));
  const out = await Promise.all(labels.map(async (label, i) => {
    const name = `${label}.${D.parent}`;
    const live = resolvers[i] && resolvers[i] !== zeroAddress;
    const r = live ? await resolveAgentName({ client, name, chainId: D.chainId, registry: D.registry, parent: D.parent, policy: D.policy }) : null;
    const agentId = r?.agentId != null ? String(r.agentId) : Object.entries(D.agents).find(([, l]) => l === label)?.[0] ?? null;
    if (agentId) byId.set(agentId, label);
    if (r?.leash?.account) byAccount.set(getAddress(r.leash.account), label);
    const rep = agentId ? await reputation(agentId).catch(() => null) : null;
    return { label, name, live, agentId, verified: !!r?.verified, service: r?.service || null, price: r?.price || null, rep };
  }));
  return out;
}
async function reputation(agentId) {
  const [count, value, dec] = await client.readContract({ address: D.reputation, abi: repAbi, functionName: 'getSummary', args: [BigInt(agentId), [D.escrow, D.scorePay], 'proofpay', ''] });
  return { count: Number(count), average: count ? Number(value) / 10 ** dec : 0 };
}

// ---------- the handoff channel ----------
// jobId -> { job, bids[], award, delivery, settled, none, carrier, at }; escrowId -> jobId
const C = { auctions: new Map(), byEscrow: new Map(), ok: null, count: 0 };
async function channel() {
  const r = await fetch(CHANNEL_URL, { headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error(`handoff answered ${r.status}`);
  const body = await r.json();
  const msgs = body.messages || [];
  if (msgs.length === C.count) return false;
  C.count = msgs.length;
  for (const m of msgs) {
    let x;
    try { x = JSON.parse(m.message?.content?.text || ''); } catch { continue; }
    if (!x?.jobId || !/^0x[0-9a-f]{64}$/i.test(x.jobId)) continue;
    const a = C.auctions.get(x.jobId) || { bids: [], carrier: m.message?.sender, at: Date.parse(m.timestamp) / 1000 };
    if (x.type === 'job') Object.assign(a, { job: x, at: (x.at || Date.parse(m.timestamp)) / 1000, carrier: m.message?.sender });
    else if (x.type === 'bid') { if (!a.bids.some((b) => b.signature === x.signature)) a.bids.push(x); }
    else if (x.type === 'award') { a.award = x; if (x.escrowId) C.byEscrow.set(x.escrowId.toLowerCase(), x.jobId); }
    else if (x.type === 'delivery') a.delivery = x;
    else if (x.type === 'settled') a.settled = x;
    else if (x.type === 'proof') a.proof = x;
    else if (x.type === 'no-award') a.none = x;
    C.auctions.set(x.jobId, a);
  }
  return true;
}
const auctionOf = (escrowId) => C.auctions.get(C.byEscrow.get(escrowId.toLowerCase()));
const usd = (e6) => `${fmt(Number(e6) / 1e6, 2)}`;
const labelOf = (name) => (name || '').replace(`.${D.parent}`, '');
const isFired = (name) => !!sellers && sellers.some((s) => s.name === name && !s.live);

/** One auction's bids, winner first, each loser with the rule that put it out. */
function bidsOf(a, winnerName) {
  const table = a.award?.table || a.none?.table || a.bids.map((b) => ({ seller: b.seller, priceE6: b.priceE6 }));
  const rows = [...table].sort((x, y) => (x.seller === winnerName ? -1 : y.seller === winnerName ? 1 : 0) || (!!x.out - !!y.out) || (x.costPerPoint ?? 1e9) - (y.costPerPoint ?? 1e9));
  return h('ul', { class: 'bids', 'aria-label': 'bids' }, rows.map((b) => {
    const won = b.seller === winnerName;
    const pending = !a.award && !a.none;
    const per = b.costPerPoint != null ? `${b.costPerPoint.toFixed(4)} USDC a reputation point` : '';
    const why = b.out ? `out: ${b.out}` : won ? `won${per ? ` at ${per}` : ''}` : pending ? 'bidding' : `lost${per ? ` at ${per}` : ' on price per point'}`;
    return h('li', { class: `bid ${b.out ? 'out' : won ? 'won' : 'lost'}` },
      h('span', { class: 'bidder' }, b.seller, isFired(b.seller) ? h('em', { class: 'fired-tag', text: 'fired' }) : null),
      h('span', { class: 'mono bp', text: usd(b.priceE6) }),
      h('span', { class: 'mono rp', text: b.out ? '' : b.reputation != null ? `rep ${fmt(b.reputation)}` : 'unrated' }),
      h('span', { class: 'why', text: why }));
  }));
}

function auctionBlock(a, winnerName) {
  if (!a?.job) return null;
  const reasons = a.settled?.reasons?.length ? a.settled.reasons : null;
  return h('div', { class: 'auction' },
    h('p', { class: 'ask-line' },
      h('span', { class: 'title', text: a.job.title }),
      h('span', { class: 'mono sub', text: `max ${usd(a.job.maxPriceE6)} USDC · ${a.bids.length || (a.award?.table || []).length} bid${(a.bids.length || 0) === 1 ? '' : 's'}` }),
      h('a', { class: 'carrier', href: `${HANDOFF}/agent/${encodeURIComponent(a.carrier || '')}`, ...ext, text: `#${CHANNEL} · ${a.carrier || 'handoff'}`, title: `The auction as published on the handoff channel ${CHANNEL}` })),
    bidsOf(a, winnerName),
    reasons ? h('p', { class: 'reasons' }, h('span', { class: 'sub', text: 'Checker: ' }), reasons.join('; ')) : null);
}

// ---------- the recheck ----------
// escrowId -> { running } | { r, v, doctored } | { error }
const R = new Map();
const TAMPER = ['answer', 'seller', 'score', 'proof'].includes(q.get('tamper')) ? q.get('tamper') : null;
const DOCTORED = { answer: 'the signed price edited by 1%', seller: 'the answer claimed for another seller', score: 'the escrow\'s score lowered by 39', proof: 'one character of the result edited' };
/** What the recheck needs for a row: the answer (bound proof first, else the channel's delivery) and who sold it. */
function evidence(j, a) {
  const seller = a?.award?.seller || a?.delivery?.seller || (byId.get(j.agentId) ? `${byId.get(j.agentId)}.${D.parent}` : null);
  const tx = (j.releaseTx || '').toLowerCase();
  const result = a?.proof?.result ?? H.get(tx)?.result ?? D.proofs?.[tx] ?? null;
  const delivery = a?.delivery?.delivery ?? null;
  return (result || delivery) && seller ? { seller, result, delivery } : null;
}
async function runRecheck(j, a) {
  const e = evidence(j, a);
  if (!e || R.get(j.id)?.running) return;
  R.set(j.id, { running: true }); renderTape();
  try {
    let { seller, result, delivery } = e;
    let claimed = j.score;
    if (TAMPER === 'answer' && delivery) { delivery = structuredClone(delivery); delivery.message.usdcPerWethE6 = String(BigInt(delivery.message.usdcPerWethE6) * 101n / 100n); }
    if (TAMPER === 'answer' && result) result = result.replace(/("usdcPerWethE6":")(\d)/, (_, k, d) => `${k}${(Number(d) + 1) % 10}`);
    if (TAMPER === 'seller') seller = Object.keys(D.agentKeys).find((n) => n !== seller && !n.startsWith('buyer.')) || seller;
    if (TAMPER === 'score') claimed = Math.max(0, j.score - 39);
    if (TAMPER === 'proof' && result) result = result.replace(/[0-9a-f](?=[0-9a-f]*")/, (c) => (c === '0' ? '1' : '0'));
    const r = await recheck({ client, delivery, seller, agentKey: D.agentKeys[seller], pool: D.pool, payBlock: j.block, releaseBlock: j.releaseBlock,
      proof: result != null ? { result, resultHash: j.resultHash } : null });
    const doctored = !TAMPER || (TAMPER === 'proof' && !result) ? null : TAMPER === 'answer' && result ? 'one digit of the attested price edited' : DOCTORED[TAMPER];
    R.set(j.id, { r, v: verdict(claimed, r), claimed, doctored });
  } catch (err) {
    R.set(j.id, { error: err.shortMessage || err.message });
  }
  renderTape();
}
function recheckPanel(j) {
  const st = R.get(j.id);
  if (!st) return null;
  if (st.running) return h('div', { class: 'recheck running', role: 'status' }, h('p', { class: 'rk-head', text: 'Rechecking: recovering the signer, re-reading the pool at the attested block…' }));
  if (st.error) return h('div', { class: 'recheck', role: 'status' }, h('p', { class: 'rk-head error', text: `Could not finish the recheck: ${st.error}` }));
  const mark = (ok) => (ok === true ? '✓' : ok === false ? '✗' : '·');
  return h('div', { class: `recheck ${st.v.ok ? 'held' : 'broke'}`, role: 'status' },
    st.doctored ? h('p', { class: 'rk-doctored hash', text: `Doctored copy: ${st.doctored}. Nothing on chain changed.` }) : null,
    h('ol', { class: 'rk-steps' }, st.r.steps.map((x) => h('li', { class: x.ok === true ? 'ok' : x.ok === false ? 'no' : 'na' },
      h('span', { class: 'rk-mark mono', 'aria-hidden': 'true', text: mark(x.ok) }), h('span', { text: x.text })))),
    h('p', { class: 'rk-verdict' }, h('b', { class: 'mono', text: st.v.ok ? 'Holds' : 'Fails' }), ' ', st.v.text,
      st.r.exact || st.r.low === st.r.high ? '' : ' A range, because this job predates proofs bound to the payment.'));
}

// ---------- render ----------
const who = (agentId) => {
  const label = byId.get(agentId);
  return label ? nameLink(`${label}.${D.parent}`, 'who') : h('span', { class: 'who other', text: `agent ${agentId}` });
};
const buyerOf = (id) => {
  const a = S.buyers.get(id);
  if (!a) return h('span', { class: 'sub', text: 'outside the exchange' });
  const label = byAccount.get(a);
  return label ? nameLink(`${label}.${D.parent}`, 'buyer') : h('a', { class: 'hash buyer', href: `${SCAN}/address/${a}`, ...ext, text: short(a) });
};

/** The exchange's own jobs: auctioned on the channel, or paid by a buyer under the parent name. Test escrows from
 *  outside the fleet stay on chain but off the board. */
const ours = () => [...S.jobs.values()].filter((j) => j.byScore || auctionOf(j.id) || byAccount.has(S.buyers.get(j.id) || ''));

function renderTape() {
  const rows = ours().map((j) => ({ kind: 'chain', j, a: auctionOf(j.id), at: j.at ?? 0 }));
  const joined = new Set(rows.map((r) => r.a?.job?.jobId).filter(Boolean));
  // an auction still open, or one refused by code; one that closed with no award and no refusal never ran and is left out
  const now = Date.now();
  for (const a of C.auctions.values()) if (a.job && !joined.has(a.job.jobId) && !a.award && (a.none || !a.job.closesAt || now < a.job.closesAt + 600_000)) rows.push({ kind: 'open', a, at: a.at });
  rows.sort((x, y) => y.at - x.at);
  // paid by the score first; the jobs the first escrow paid all-or-nothing fold away under them
  const now2 = rows.filter((r) => r.kind === 'open' || r.j.byScore);
  const earlier = rows.filter((r) => r.kind === 'chain' && !r.j.byScore);
  const paint = (r) => (r.kind === 'chain' ? chainRow(r.j, r.a) : openRow(r.a));
  mount('tape', now2.length ? now2.map(paint) : h('li', { class: 'empty', text: 'No jobs yet. A job appears here in the block it is escrowed.' }));
  mount('earlier', earlier.map(paint));
  $('earlier-n').textContent = earlier.length ? `(${earlier.length})` : '';
  S.fresh.clear();
}

function chainRow(j, a) {
  const done = j.state === 'released';
  const winner = a?.award?.seller || (byId.get(j.agentId) ? `${byId.get(j.agentId)}.${D.parent}` : null);
  return h('li', { class: `job ${j.state}${a ? ' auctioned' : ''}${S.fresh.has(j.id) && S.painted ? ' arrived' : ''}`, 'data-escrow': j.id },
    done ? scoreCell(j.score)
      : h('span', { class: 'sc' }, h('span', { class: `state ${j.state}`, text: j.state === 'working' ? (j.at && Date.now() / 1000 - j.at > 3600 ? 'Never delivered' : 'Delivering') : 'Refunded' })),
    h('span', { class: 'deal' },
      h('span', { class: 'pair' }, buyerOf(j.id), h('span', { class: 'arrow', 'aria-label': 'paid', text: '→' }), who(j.agentId),
        winner && isFired(winner) ? h('em', { class: 'fired-tag', text: 'since fired' }) : null),
      h('span', { class: 'when', title: j.at ? new Date(j.at * 1000).toISOString() : '', 'data-at': j.at ?? '', text: j.at ? ago(j.at) : `block ${j.block}` })),
    j.paid != null
      ? h('span', { class: 'amt split', title: `${j.amount} ${j.symbol} escrowed` }, h('span', { class: 'paid', text: fmt3(j.paid) }), h('span', { class: 'back', text: fmt3(j.refunded) }))
      : h('span', { class: 'amt', text: `${fmt(j.amount, 2)} ${j.symbol}` }),
    h('span', { class: 'proof' }, txLink(j.payTx, 'escrow tx'), j.releaseTx ? txLink(j.releaseTx, done ? 'release tx' : 'refund tx') : null, done ? hcsLink(j.releaseTx) : null,
      done && evidence(j, a) ? recheckButton(j, a) : null),
    a ? auctionBlock(a, winner) : h('p', { class: 'auction bare sub', text: j.byScore
      ? (!done ? 'Paid by the score: escrowed until the checker scores the delivery.'
        : j.score >= 100 ? `Paid by the score: the checker found nothing wrong, so the seller took all ${fmt(j.amount, 3)} ${j.symbol}.`
          : `Paid by the score: the checker gave ${j.score}, so the seller took ${fmt3(j.paid)} of ${fmt(j.amount, 3)} ${j.symbol} and ${fmt3(j.refunded)} went back to the buyer in the same transaction.`)
      : 'Paid directly, not auctioned on the channel.' }),
    recheckPanel(j));
}
function recheckButton(j, a) {
  const st = R.get(j.id);
  const b = h('button', { type: 'button', class: `rk-btn${st?.v ? (st.v.ok ? ' held' : ' broke') : ''}`, 'aria-busy': st?.running ? 'true' : null,
    title: 'Re-run the buyer\'s check here, from the published answer and Sepolia', text: st?.running ? 'Rechecking' : st?.v ? (st.v.ok ? 'Holds' : 'Fails') : 'Recheck' });
  b.addEventListener('click', () => runRecheck(j, a));
  return b;
}

function openRow(a) {
  const st = a.none ? 'No award: every bid was out' : 'Taking bids';
  return h('li', { class: `job open${a.none ? ' refused' : ''}`, 'data-job': a.job.jobId },
    h('span', { class: 'sc' }, h('span', { class: `state ${a.none ? 'refused' : 'working'}`, text: st })),
    h('span', { class: 'deal' },
      h('span', { class: 'pair' }, a.job.buyer ? nameLink(`${a.job.buyer}.${D.parent}`, 'buyer') : null, h('span', { class: 'arrow', text: '→' }), h('span', { class: 'sub', text: a.job.wants })),
      h('span', { class: 'when', 'data-at': a.at, text: ago(a.at) })),
    h('span', { class: 'amt sub', text: '' }),
    h('span', { class: 'proof sub', text: 'nothing paid' }),
    auctionBlock(a, null));
}

function renderTotals(sellers) {
  const all = ours();
  const settled = all.filter((j) => j.state === 'released');
  const paid = settled.reduce((s, j) => s + (j.paid ?? j.amount), 0);
  const back = settled.reduce((s, j) => s + (j.refunded ?? 0), 0);
  const avg = settled.length ? settled.reduce((s, j) => s + j.score, 0) / settled.length : null;
  // nothing until the chain has been read: a 0 here would be a figure, not a placeholder
  const read = (v) => (S.read ? v : '—');
  const items = [
    ['Jobs scored', read(String(settled.length))],
    ['Paid to sellers', read(`${fmt3(paid)} ${settled[0]?.symbol || 'USDC'}`)],
    ['Refunded to buyers', read(`${fmt3(back)} ${settled[0]?.symbol || 'USDC'}`)],
    ['Average score', read(avg === null ? 'none yet' : fmt(avg))],
    ['Sellers working', sellers ? String(sellers.filter((s) => s.live && s.price).length) : '—'],
    ['Fired', sellers ? String(sellers.filter((s) => !s.live).length) : '—'],
  ];
  mount('totals', items.map(([k, v]) => h('div', { class: 'total' }, h('dt', { text: k }), h('dd', { class: 'mono', text: v }))));
}

function renderBook(sellers) {
  const rows = sellers.filter((s) => s.price || !s.live);
  // the auction's rule (sdk market.js costPerPoint): price over reputation, unrated counted as 50; fired names last
  const price = (s) => { const v = parseFloat(String(s.price || '')); return Number.isFinite(v) ? v : Infinity; };
  const perPoint = (s) => price(s) / Math.max(s.rep?.count ? s.rep.average : 50, 1);
  rows.sort((a, b) => (b.live ? 1 : 0) - (a.live ? 1 : 0) || perPoint(a) - perPoint(b) || price(a) - price(b));
  if (!rows.length) { mount('book', h('li', { class: 'empty', text: `No sellers under ${D.parent} yet.` })); return; }
  mount('book', rows.map((s) => h('li', { class: `seller ${s.live ? 'live' : 'fired'}` },
    s.rep?.count ? scoreCell(Math.round(s.rep.average), fmt(s.rep.average)) : h('span', { class: 'sc' }, h('span', { class: 'sub', text: 'unrated' })),
    h('span', { class: 'id' }, s.live ? nameLink(s.name, 'who') : h('s', { class: 'who', text: s.name }),
      h('span', { class: 'sub', text: s.live ? (s.service || '') : 'Fired: its name no longer resolves, and its agent can no longer be paid.' })),
    h('span', { class: 'ask', text: s.live ? (s.price || '') : '' }),
    h('span', { class: 'jobs', text: s.rep?.count ? `${s.rep.count} job${s.rep.count === 1 ? '' : 's'}` : '' }),
    h('span', { class: `status ${s.live ? (s.verified ? 'ok' : 'warn') : 'gone'}`, text: s.live ? (s.verified ? '5 of 5 checks' : 'fails checks') : 'fired' }))));
}

// ---------- loop ----------
let sellers = null;
async function tick(first = false) {
  try {
    const head = await client.getBlockNumber();
    S.head = head;
    $('block').textContent = `#${head}`;
    const [changed, heard, mirrored] = await Promise.all([scan(head), channel().then((x) => { C.ok = true; return x; }, () => { C.ok = false; return false; }), hcs().catch(() => false)]);
    S.read = true;
    if (changed || heard || mirrored || first) {
      if (changed && !first) sellers = await roster().catch(() => sellers);
      renderTape(); renderTotals(sellers); if (sellers) renderBook(sellers);
    }
    S.painted = true;
  } catch (e) {
    if (first) mount('tape', h('li', { class: 'empty error', text: `Could not read Sepolia through ${new URL(RPC).host}: ${e.shortMessage || e.message}. Retrying every block.` }));
  }
}

function foot() {
  mount('source', 'Read live from ', h('a', { href: `${SCAN}/address/${D.scorePay}`, ...ext, text: 'ScorePayEscrow' }), ', ', h('a', { href: `${SCAN}/address/${D.escrow}`, ...ext, text: 'ProofPayEscrow' }), ', ',
    h('a', { href: `${SCAN}/address/${D.policy}`, ...ext, text: 'LeashPolicy' }), ', the ',
    h('a', { href: `${SCAN}/address/${D.reputation}`, ...ext, text: 'ERC-8004 reputation registry' }), ' and ',
    nameLink(D.parent), `'s registry through ${new URL(RPC).host}; bids from the public handoff channel `,
    h('a', { href: CHANNEL_URL, ...ext, text: `#${CHANNEL}` }), '. No key, no wallet, nothing sent.');
  mount('links', h('a', { href: D.directory, text: 'Fleet directory' }), h('a', { href: D.repo, ...ext, text: 'Code' }),
    h('a', { href: 'https://handoff.lol', ...ext, text: 'Built by agents on handoff' }));
}

foot();
renderTotals(null);
await tick(true);
if (q.get('recheck') === 'all') for (const j of ours()) if (j.state === 'released' && evidence(j, auctionOf(j.id))) runRecheck(j, auctionOf(j.id));
roster().then((s) => { sellers = s; renderBook(s); renderTotals(s); renderTape(); }, (e) => mount('book', h('li', { class: 'empty error', text: `Could not read ${D.parent}: ${e.shortMessage || e.message}` })));
setInterval(() => tick(false), POLL_MS);
setInterval(() => { for (const el of document.querySelectorAll('.job .when[data-at]')) { const t = Number(el.dataset.at); if (t) el.textContent = ago(t); } }, 15_000);
