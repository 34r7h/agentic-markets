// Leashed Exchange owner console. Every number on the page is a live Sepolia read; nothing is simulated. Approve and cancel are
// the owner's EIP-712 signature from an injected wallet, submitted by that same wallet: the owner holds a broadcaster
// seat on each governed account (blox/owner-broadcaster.mjs), so there is no relay, no server and no localhost.
// The RPC is fixed at build time. Only a dev build (LEASH_DEV=1) honours ?rpc=, for an anvil fork: a link that pointed a
// real owner's console at another RPC could hide a request or ask for a different signature. Whatever the account's view
// functions return, the page checks it against the call it expects and refuses to sign anything else.
import { createPublicClient, createWalletClient, custom, http, fallback, formatUnits, parseUnits, parseAbi, getAddress, decodeEventLog, keccak256, toHex } from 'viem';
import { sepolia } from 'viem/chains';

const D = __LEASH__;
const q = new URLSearchParams(location.search);
const RPC = (D.dev && q.get('rpc')) || D.rpc;
const SCAN = 'https://sepolia.etherscan.io';
const rpcT = (u) => http(u, { batch: { wait: 16 }, retryCount: 3, retryDelay: 400 });
const pinned = RPC !== D.rpc || !D.fallback?.length;
const pub = createPublicClient({ chain: sepolia, transport: pinned ? rpcT(RPC) : fallback([RPC, ...D.fallback].map(rpcT)) });
const STATUS = ['NONE', 'PENDING', 'APPROVED', 'CANCELLED', 'EXPIRED'];
const repAbi = parseAbi(['function getSummary(uint256 agentId, address[] clientAddresses, string tag1, string tag2) view returns (uint64 count, int128 summaryValue, uint8 summaryValueDecimals)']);
const erc20 = parseAbi(['function balanceOf(address) view returns (uint256)']);
const ownerAbi = parseAbi(['function owner() view returns (address)', 'function getBroadcasters() view returns (address[])']);
const guardEvents = parseAbi(['event TransactionEvent(uint256 indexed txId, bytes4 indexed functionHash, uint8 status, address indexed requester, address target, bytes32 operationType, bytes32 resultHash)']);
const FAILED = 6;
const SELECTOR_NAMES = { '0x': 'call' };

const lc = (s) => String(s).toLowerCase();
const utc = (secs) => { const d = new Date(Number(secs) * 1000); return Number.isFinite(d.getTime()) ? `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC` : 'never'; };
const short = (a) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : '');
const tok = (addr) => D.tokens[lc(addr)] || { symbol: short(addr), decimals: 18 };
const fmt = (v, addr, max = 6) => {
  const t = tok(addr);
  const n = Number(formatUnits(BigInt(v), t.decimals));
  return `${n.toLocaleString('en-US', { maximumFractionDigits: n < 0.01 ? 8 : max })} ${t.symbol}`;
};
const agentById = new Map(D.agents.map((a) => [a.agentId, a]));
const agentByAccount = new Map(D.agents.map((a) => [lc(a.account), a]));
const knownVerifier = new Set(D.verifiers.map(lc));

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
const txLink = (hash, label) => h('a', { class: 'tx', href: `${SCAN}/tx/${hash}`, target: '_blank', rel: 'noopener', text: label || short(hash) });
const addrLink = (a, label) => h('a', { class: 'addr', href: `${SCAN}/address/${a}`, target: '_blank', rel: 'noopener', text: label || short(a) });
function mount(id, ...nodes) { const el = $(id); el.replaceChildren(...nodes.flat(Infinity).filter((n) => n != null && n !== false)); return el; }

let toastTimer;
function toast(msg, kind = 'info', hash) {
  const t = mount('toast', h('span', { text: msg }), hash ? txLink(hash, 'view tx') : null);
  t.className = `toast show ${kind}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.className = 'toast'; }, kind === 'error' ? 9000 : 6000);
}

// ---------- reads ----------
const rd = (functionName, args) => pub.readContract({ address: D.policy, abi: D.policyAbi, functionName, args });

async function readAgent(a) {
  const [cap, spent, remaining, balance, owner, rep] = await Promise.all([
    rd('dailyCap', [a.account, a.token]), rd('spentToday', [a.account, a.token]), rd('remainingToday', [a.account, a.token]),
    pub.readContract({ address: a.token, abi: erc20, functionName: 'balanceOf', args: [a.account] }),
    pub.readContract({ address: a.account, abi: ownerAbi, functionName: 'owner' }).catch(() => null),
    pub.readContract({ address: D.reputation, abi: repAbi, functionName: 'getSummary', args: [BigInt(a.agentId), [D.escrow], 'proofpay', ''] }).catch(() => null),
  ]);
  const reputation = rep ? { count: Number(rep[0]), average: rep[0] ? Number(rep[1]) / 10 ** rep[2] : 0 } : null;
  return { ...a, cap, spent, remaining, balance, owner, reputation };
}

async function readRequests(a) {
  const ids = await rd('requestIdsOf', [a.account]);
  const rows = await Promise.all([...ids].map(async (id) => {
    const [p, status, expiresAt, account] = await rd('requestOf', [id]);
    return { id, p, status: Number(status), expiresAt: Number(expiresAt), account, agent: a };
  }));
  return rows;
}

async function readActivity() {
  const latest = await pub.getBlockNumber();
  const from = BigInt(D.policyBlock);
  const accounts = [...new Set([...D.agents.map((a) => a.account), ...(D.extraAccounts || [])])];
  const [policyLogs, guardLogs] = await Promise.all([
    pub.getLogs({ address: D.policy, fromBlock: from, toBlock: latest }),
    pub.getLogs({ address: accounts, event: guardEvents[0], fromBlock: from, toBlock: latest }).catch(() => []),
  ]);
  const items = [];
  for (const l of policyLogs) {
    let ev;
    try { ev = decodeEventLog({ abi: D.policyAbi, data: l.data, topics: l.topics }); } catch { continue; }
    items.push({ kind: ev.eventName, args: ev.args, tx: l.transactionHash, block: l.blockNumber, idx: l.logIndex, address: ev.args.account });
  }
  for (const l of guardLogs) {
    if (Number(l.args.status) !== FAILED) continue;
    items.push({ kind: 'Refused', args: l.args, tx: l.transactionHash, block: l.blockNumber, idx: l.logIndex, address: l.address });
  }
  items.sort((x, y) => (x.block === y.block ? y.idx - x.idx : Number(y.block - x.block)));
  const top = items.slice(0, 40);
  const blocks = [...new Set(top.map((i) => i.block))];
  const times = new Map(await Promise.all(blocks.map(async (b) => [b, Number((await pub.getBlock({ blockNumber: b })).timestamp)])));
  for (const i of top) i.time = times.get(i.block);
  return { items: top, total: items.length };
}

// ---------- views ----------
const nameOf = (account) => agentByAccount.get(lc(account))?.name || (lc(account) === lc(D.demoAccount || '') ? 'demo account' : short(account));

function ago(t) {
  const s = Math.max(0, Math.floor(Date.now() / 1000) - t);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}
function countdown(t) {
  const s = t - Math.floor(Date.now() / 1000);
  if (s <= 0) return 'expired';
  const hh = Math.floor(s / 3600), mm = Math.floor((s % 3600) / 60), ss = s % 60;
  return `${hh ? `${hh}h ` : ''}${String(mm).padStart(2, '0')}m ${String(ss).padStart(2, '0')}s`;
}
function untilUtcMidnight() {
  const s = 86400 - (Math.floor(Date.now() / 1000) % 86400);
  return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`;
}

function fleetCard(a) {
  const pct = a.cap > 0n ? Math.min(100, Number((a.spent * 10000n) / a.cap) / 100) : 0;
  const rep = a.reputation;
  return h('article', { class: 'agent' },
    h('header', {},
      h('div', { class: 'who' },
        h('h3', { text: a.name }),
        h('div', { class: 'meta' }, 'account ', addrLink(a.account), ' · agent #', h('span', { text: a.agentId }))),
      h('div', { class: `rep ${rep && rep.count ? (rep.average >= 50 ? 'good' : 'bad') : ''}`, title: 'ERC-8004 reputation written by the escrow on each verified release' },
        h('b', { text: rep && rep.count ? rep.average.toFixed(0) : '—' }),
        h('small', { text: rep ? `${rep.count} review${rep.count === 1 ? '' : 's'}` : 'n/a' }))),
    h('div', { class: 'leash', role: 'meter', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(pct.toFixed(1)), 'aria-label': `${a.label} spent today` },
      (() => { const f = h('div', { class: `fill ${pct >= 100 ? 'taut' : pct >= 75 ? 'tight' : ''}` }); f.style.width = `${pct}%`; return f; })()),
    h('dl', { class: 'nums' },
      h('div', {}, h('dt', { text: 'cap / day' }), h('dd', { text: fmt(a.cap, a.token) })),
      h('div', {}, h('dt', { text: 'spent today' }), h('dd', { text: fmt(a.spent, a.token) })),
      h('div', {}, h('dt', { text: 'left' }), h('dd', { text: fmt(a.remaining, a.token) })),
      h('div', {}, h('dt', { text: 'balance' }), h('dd', { text: fmt(a.balance, a.token) }))),
    h('footer', {},
      h('span', { class: 'muted', text: `resets in ${untilUtcMidnight()} (UTC)` }),
      h('button', { class: 'ghost danger', type: 'button', onclick: () => pruneHint(a) }, 'Prune')));
}

function requestCard(r) {
  const now = Math.floor(Date.now() / 1000);
  const live = r.status === 1 && r.expiresAt > now;
  const st = r.status === 1 && !live ? 'EXPIRED' : STATUS[r.status];
  const payee = agentById.get(String(r.p.agentId));
  const verifierOk = knownVerifier.has(lc(r.p.verifier));
  const longDeadline = Number(r.p.deadline) > now + 30 * 86400;
  const flags = [
    !payee && h('li', { class: 'flag', text: `payee agent #${r.p.agentId} is not in this fleet` }),
    !verifierOk && h('li', { class: 'flag', text: `verifier ${short(r.p.verifier)} is not a known verifier` }),
    longDeadline && h('li', { class: 'flag', text: 'escrow deadline is more than 30 days out' }),
  ].filter(Boolean);
  const busy = { v: false };
  const act = (action) => async (e) => {
    if (busy.v) return;
    busy.v = true;
    const btns = e.currentTarget.parentElement.querySelectorAll('button');
    btns.forEach((b) => { b.disabled = true; });
    try { await ownerAct(r.agent.account, action, r.id, e.currentTarget); } finally { busy.v = false; btns.forEach((b) => { b.disabled = false; }); }
  };
  return h('article', { class: `req ${st.toLowerCase()}` },
    h('header', {},
      h('div', {},
        h('span', { class: 'pill', text: st[0] + st.slice(1).toLowerCase() }),
        h('h3', {}, `#${r.id} `, h('span', { class: 'from', text: r.agent.name }), ' → ', h('span', { class: 'to', text: payee ? payee.name : `agent #${r.p.agentId}` }))),
      live ? h('div', { class: 'clock', 'data-expires': String(r.expiresAt), text: countdown(r.expiresAt) }) : null),
    h('p', { class: 'ask' },
      h('b', { text: fmt(r.p.amountOut, r.p.tokenOut) }),
      h('span', { class: 'muted', text: ` for up to ${fmt(r.p.maxIn, r.p.tokenIn)} from the account` })),
    h('dl', { class: 'facts' },
      h('div', {}, h('dt', { text: 'verifier' }), h('dd', {}, addrLink(r.p.verifier))),
      h('div', {}, h('dt', { text: 'escrow deadline' }), h('dd', { text: utc(r.p.deadline) })),
      h('div', {}, h('dt', { text: 'task' }), h('dd', { class: 'mono', text: short(r.p.taskId) }))),
    flags.length ? h('ul', { class: 'flags' }, flags) : null,
    live ? h('div', { class: 'actions' },
      h('button', { class: 'primary', type: 'button', onclick: act('approve') }, 'Approve'),
      h('button', { class: 'ghost', type: 'button', onclick: act('cancel') }, 'Cancel')) : null);
}

const KIND = {
  Paid: { cls: 'paid', text: (i) => [nameOf(i.args.account), ' paid agent #', String(i.args.agentId), ' ', h('span', { class: 'amt', text: fmt(i.args.spentIn, agentByAccount.get(lc(i.args.account))?.token || Object.keys(D.tokens)[0]) })] },
  Requested: { cls: 'requested', text: (i) => [nameOf(i.args.account), ` asked the owner for request #${i.args.id}`] },
  Approved: { cls: 'approved', text: (i) => [`Owner approved request #${i.args.id}; escrow funded`] },
  Cancelled: { cls: 'cancelled', text: (i) => [`Owner cancelled request #${i.args.id}`] },
  CapSet: { cls: 'cap', text: (i) => [`Cap set for ${nameOf(i.args.account)}: `, h('span', { class: 'amt', text: `${fmt(i.args.cap, i.args.token)}/day` })] },
  RefundForwarded: { cls: 'cap', text: (i) => [`Refund of ${fmt(i.args.amount, agentByAccount.get(lc(i.args.account))?.token || Object.keys(D.tokens)[0])} forwarded to ${nameOf(i.args.account)}`] },
  Refused: { cls: 'refused', text: (i) => [`Guard refused a call on ${nameOf(i.address)}: the inner call failed and nothing moved`] },
};

function activityRow(i) {
  const k = KIND[i.kind];
  return h('li', { class: `ev ${k.cls}` },
    h('span', { class: 'ico', 'aria-hidden': 'true' }),
    h('span', { class: 'what' }, k.text(i)),
    h('span', { class: 'when' }, h('time', { text: i.time ? ago(i.time) : '' }), ' ', txLink(i.tx)));
}

// ---------- owner actions ----------
let wallet = { address: null };
const eth = () => window.ethereum;

async function connect() {
  if (!eth()) { toast('No injected wallet found: install one, or open this page in a wallet browser.', 'error'); return null; }
  const [a] = await eth().request({ method: 'eth_requestAccounts' });
  wallet.address = getAddress(a);
  const chainId = Number(await eth().request({ method: 'eth_chainId' }));
  if (chainId !== D.chainId) {
    try { await eth().request({ method: 'wallet_switchEthereumChain', params: [{ chainId: `0x${D.chainId.toString(16)}` }] }); } catch { /* checked below */ }
    if (Number(await eth().request({ method: 'eth_chainId' })) !== D.chainId) { wallet.address = null; toast('Switch your wallet to Sepolia, then connect again.', 'error'); return null; }
  }
  renderWallet();
  return wallet.address;
}

function renderWallet() {
  const owners = new Set(state.agents.map((a) => a.owner && lc(a.owner)).filter(Boolean));
  const isOwner = wallet.address && owners.has(lc(wallet.address));
  mount('wallet', wallet.address
    ? h('span', { class: `who ${isOwner ? 'owner' : ''}`, title: isOwner ? 'This wallet owns the fleet accounts' : 'This wallet does not own the fleet accounts' },
      h('i', { class: 'dot' }), short(wallet.address), isOwner ? ' · owner' : ' · not owner')
    : h('button', { class: 'primary small', type: 'button', onclick: () => connect().catch((e) => toast(e.shortMessage || e.message, 'error')) }, 'Connect wallet'));
}

// What the owner is about to sign, checked field by field against what this page expects: the account's own EIP-712
// domain on Sepolia, a call from the owner to LeashPolicy's approve(id) or cancel(id), no value and no payment.
const SELECTOR = { approve: '0xb759f954', cancel: '0x40e58ee5' };
const ZERO = '0x0000000000000000000000000000000000000000';
function checkTyped(td, { account, action, id, owner }) {
  const m = td?.message || {};
  const x = m.txRecord?.params || {};
  const pay = m.txRecord?.payment || {};
  const mp = m.params || {};
  const word = `0x${BigInt(id).toString(16).padStart(64, '0')}`;
  const bad = [
    td?.primaryType !== 'MetaTransaction' && 'primary type',
    td?.domain?.name !== 'Bloxchain' && 'domain name',
    Number(td?.domain?.chainId) !== D.chainId && 'chain',
    lc(td?.domain?.verifyingContract) !== lc(account) && 'verifying contract',
    lc(x.requester) !== lc(owner) && 'requester',
    lc(x.target) !== lc(D.policy) && 'target',
    BigInt(x.value ?? 1) !== 0n && 'value',
    lc(x.executionSelector) !== SELECTOR[action] && 'function',
    lc(x.executionParams) !== word && 'request id',
    (lc(pay.recipient ?? '') !== ZERO || BigInt(pay.nativeTokenAmount ?? 1) !== 0n || BigInt(pay.erc20TokenAmount ?? 1) !== 0n) && 'payment',
    Number(mp.chainId) !== D.chainId && 'signed chain',
    lc(mp.handlerContract) !== lc(account) && 'handler',
    lc(mp.signer) !== lc(owner) && 'signer',
  ].filter(Boolean);
  if (bad.length) throw new Error(`The account returned a call that does not match ${action} #${id} (${bad.join(', ')}). Nothing was signed.`);
}

// The governed call the owner signs: LeashPolicy.approve(id) or cancel(id), under the operation name the account's guard
// registered for it. The account's own view functions build the meta-transaction; checkTyped holds it to that call.
const OP = { approve: 'LEASH_APPROVE', cancel: 'LEASH_CANCEL' };
// Bloxchain's requestAndApproveExecution handler and its SIGN_META_REQUEST_AND_APPROVE action (TxAction 3), and the
// EIP-712 types every Bloxchain account verifies (EngineBlox's MetaTxRecord: txId, params, payment).
const REQUEST_AND_APPROVE = '0xde0df793';
const SIGN_META_REQUEST_AND_APPROVE = 3;
const COMPLETED = 5;
const META_TYPES = {
  MetaTransaction: [{ name: 'txRecord', type: 'MetaTxRecord' }, { name: 'params', type: 'MetaTxParams' }, { name: 'data', type: 'bytes' }],
  MetaTxRecord: [{ name: 'txId', type: 'uint256' }, { name: 'params', type: 'TxParams' }, { name: 'payment', type: 'PaymentDetails' }],
  TxParams: [
    { name: 'requester', type: 'address' }, { name: 'target', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'gasLimit', type: 'uint256' },
    { name: 'operationType', type: 'bytes32' }, { name: 'executionSelector', type: 'bytes4' }, { name: 'executionParams', type: 'bytes' },
  ],
  MetaTxParams: [
    { name: 'chainId', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'handlerContract', type: 'address' }, { name: 'handlerSelector', type: 'bytes4' },
    { name: 'action', type: 'uint8' }, { name: 'deadline', type: 'uint256' }, { name: 'maxGasPrice', type: 'uint256' }, { name: 'signer', type: 'address' },
  ],
  PaymentDetails: [{ name: 'recipient', type: 'address' }, { name: 'nativeTokenAmount', type: 'uint256' }, { name: 'erc20TokenAddress', type: 'address' }, { name: 'erc20TokenAmount', type: 'uint256' }],
};
const pick = (o, fields) => Object.fromEntries(fields.map((f) => [f.name, o[f.name]]));
function typedFor(unsigned, account, version) {
  const r = unsigned.txRecord;
  return {
    domain: { name: 'Bloxchain', version, chainId: Number(unsigned.params.chainId), verifyingContract: account },
    types: META_TYPES,
    primaryType: 'MetaTransaction',
    message: {
      txRecord: { txId: r.txId, params: pick(r.params, META_TYPES.TxParams), payment: pick(r.payment, META_TYPES.PaymentDetails) },
      params: { ...pick(unsigned.params, META_TYPES.MetaTxParams), action: Number(unsigned.params.action) },
      data: unsigned.data ?? '0x',
    },
  };
}
// Accounts minted before protocolVersion() existed verify against "1.0.0"; a revert means exactly that.
async function protocolVersion(account) {
  try { return await pub.readContract({ address: account, abi: D.guardAbi, functionName: 'protocolVersion' }); } catch (e) {
    if (/revert|returned no data|zero data/i.test(`${e.shortMessage} ${e.message}`)) return '1.0.0';
    throw e;
  }
}
// Measured on Sepolia: approve with swap and escrow 2,233,863 gas, cancel 1,199,750. A call estimating above this is not ours.
const MAX_GAS = 4_000_000n;

async function ownerAct(account, action, id, btn) {
  const label = btn.textContent;
  const step = (t) => { btn.textContent = t; };
  btn.disabled = true;
  try {
    const from = wallet.address || (await connect());
    if (!from) return;
    step('Preparing…');
    const [owner, seats] = await Promise.all([
      pub.readContract({ address: account, abi: ownerAbi, functionName: 'owner' }),
      pub.readContract({ address: account, abi: ownerAbi, functionName: 'getBroadcasters' }),
    ]);
    if (lc(from) !== lc(owner)) throw new Error(`Only the owner ${short(owner)} can ${action}; this wallet is ${short(from)}.`);
    if (!seats.some((s) => lc(s) === lc(owner))) throw new Error(`${short(account)} does not let its owner submit yet: run node blox/owner-broadcaster.mjs ${account} once.`);
    const client = createWalletClient({ account: from, chain: sepolia, transport: custom(eth()) });
    const read = (functionName, args) => pub.readContract({ address: account, abi: D.guardAbi, functionName, args });
    const metaTxParams = await read('createMetaTxParams', [account, REQUEST_AND_APPROVE, SIGN_META_REQUEST_AND_APPROVE, 3600n, 0n, owner]);
    const word = `0x${BigInt(id).toString(16).padStart(64, '0')}`;
    const [unsigned, version] = await Promise.all([
      read('generateUnsignedMetaTransactionForNew', [owner, D.policy, 0n, 0n, keccak256(toHex(OP[action])), SELECTOR[action], word, metaTxParams]),
      protocolVersion(account),
    ]);
    const typed = typedFor(unsigned, account, version);
    checkTyped(typed, { account, action, id, owner });
    step('Sign in wallet…');
    const signature = await client.signTypedData({ account: from, ...typed });
    const metaTx = { ...unsigned, signature };
    step('Submitting…');
    const call = { address: account, abi: D.guardAbi, functionName: 'requestAndApproveExecution', args: [metaTx], account: from };
    const gas = (await pub.estimateContractGas(call)) * 125n / 100n;
    if (gas > MAX_GAS) throw new Error(`The ${action} would need ${gas} gas, more than this call ever takes. Nothing was sent.`);
    const hash = await client.writeContract({ ...call, chain: sepolia, gas });
    step('Confirming…');
    const receipt = await pub.waitForTransactionReceipt({ hash });
    const done = receipt.status === 'success' && receipt.logs.some((l) => {
      if (lc(l.address) !== lc(account)) return false;
      try { const e = decodeEventLog({ abi: guardEvents, data: l.data, topics: l.topics }); return Number(e.args.status) === COMPLETED; } catch { return false; }
    });
    if (!done) throw Object.assign(new Error(`The ${action} landed but the guard refused its inner call; nothing moved.`), { hash });
    toast(action === 'approve' ? `Request #${id} approved: the escrow is funded.` : `Request #${id} cancelled.`, 'ok', hash);
    await refresh();
  } catch (e) {
    toast(e.shortMessage || e.details || e.message, 'error', e.hash);
  } finally {
    btn.disabled = false;
    step(label);
  }
}

function pruneHint(a) {
  toast(`Pruning revokes ${a.name}'s agent role and clears its name: node sdk/scripts/prune.mjs ${a.label} (owner keys).`, 'info');
}

function spawnForm() {
  const label = h('input', { name: 'label', required: true, pattern: '[a-z0-9-]{3,32}', placeholder: 'researcher', autocomplete: 'off', 'aria-label': 'label' });
  const cap = h('input', { name: 'cap', required: true, inputmode: 'decimal', placeholder: '5', autocomplete: 'off', 'aria-label': 'daily cap' });
  const token = h('select', { name: 'token', 'aria-label': 'token' }, ...Object.values(D.tokens).map((t) => h('option', { value: t.symbol, text: t.symbol })));
  const out = h('pre', { class: 'cmd', hidden: true });
  const form = h('form', { class: 'spawn', novalidate: true },
    h('label', {}, h('span', { text: 'label' }), h('div', { class: 'suffix' }, label, h('em', { text: `.${D.parent}` }))),
    h('label', {}, h('span', { text: 'daily cap' }), cap),
    h('label', {}, h('span', { text: 'token' }), token),
    h('button', { class: 'primary', type: 'submit' }, 'Spawn'),
    out);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const l = label.value.trim().toLowerCase();
    if (!/^[a-z0-9-]{3,32}$/.test(l)) return toast('Label: 3 to 32 of a-z, 0-9 and -.', 'error');
    try { if (parseUnits(cap.value.trim() || 'x', 18) <= 0n) throw 0; } catch { return toast('Cap must be a positive number.', 'error'); }
    out.hidden = false;
    out.textContent = `node sdk/scripts/spawn.mjs ${l} --cap ${cap.value.trim()} --token ${token.value}`;
    toast(`Spawning mints ${l}.${D.parent}'s account, role, cap and name with the owner's keys: run the command shown.`, 'info');
  });
  return form;
}

// ---------- state + render ----------
const state = { agents: [], requests: [], activity: null, block: null, error: null };

function render() {
  const pending = state.requests.filter((r) => r.status === 1 && r.expiresAt > Date.now() / 1000);
  const closed = state.requests.filter((r) => !pending.includes(r)).sort((a, b) => Number(b.id - a.id)).slice(0, 4);
  mount('pending', pending.length
    ? pending.sort((a, b) => a.expiresAt - b.expiresAt).map(requestCard)
    : h('p', { class: 'empty', text: 'Nothing waiting on you. Agents are spending inside their caps.' }),
  closed.length ? h('details', { class: 'closed' }, h('summary', { text: `${closed.length} recent closed request${closed.length === 1 ? '' : 's'}` }), closed.map(requestCard)) : null);
  $('pending-count').textContent = String(pending.length);
  mount('fleet', state.agents.map(fleetCard));
  if (state.activity) {
    mount('activity', state.activity.items.length ? state.activity.items.map(activityRow) : h('li', { class: 'empty', text: 'No on-chain activity yet.' }));
  }
  const total = state.agents.reduce((s, a) => s + (a.reputation?.count || 0), 0);
  mount('stats',
    h('div', {}, h('b', { text: String(state.agents.length) }), h('span', { text: state.agents.length === 1 ? ' agent' : ' agents' })),
    h('div', { class: pending.length ? 'due' : '' }, h('b', { text: String(pending.length) }), h('span', { text: ' waiting on you' })),
    h('div', {}, h('b', { text: String(total) }), h('span', { text: total === 1 ? ' verified job' : ' verified jobs' })),
    h('div', {}, h('b', { text: state.activity ? String(state.activity.total) : '…' }), h('span', { text: ' events on chain' })));
  $('block').textContent = state.block ? `block ${state.block}` : '';
  renderWallet();
}

let refreshing = false;
async function refresh() {
  if (refreshing) return;
  refreshing = true;
  try {
    const [agents, reqs, block] = await Promise.all([
      Promise.all(D.agents.map(readAgent)),
      Promise.all(D.agents.map(readRequests)).then((x) => x.flat()),
      pub.getBlockNumber(),
    ]);
    Object.assign(state, { agents, requests: reqs, block, error: null });
    render();
    state.activity = await readActivity().catch(() => state.activity);
    render();
    $('net').className = 'net live';
  } catch (e) {
    $('net').className = 'net down';
    toast(`Sepolia read failed: ${e.shortMessage || e.message}`, 'error');
  } finally {
    refreshing = false;
  }
}

function tick() {
  for (const el of document.querySelectorAll('[data-expires]')) el.textContent = countdown(Number(el.dataset.expires));
}

function boot() {
  mount('links',
    h('a', { href: `${SCAN}/address/${D.policy}#code`, target: '_blank', rel: 'noopener', text: 'LeashPolicy' }),
    h('a', { href: 'https://github.com/34r7h/agentic-markets', target: '_blank', rel: 'noopener', text: 'GitHub' }));
  mount('spawn', spawnForm());
  if (eth()?.on) {
    eth().on('accountsChanged', (a) => { wallet.address = a[0] ? getAddress(a[0]) : null; renderWallet(); });
    eth().on('chainChanged', (c) => { if (Number(c) !== D.chainId) { wallet.address = null; renderWallet(); toast('Your wallet left Sepolia; connect again to act.', 'error'); } });
  }
  if (eth()) eth().request({ method: 'eth_accounts' }).then((a) => { if (a[0]) { wallet.address = getAddress(a[0]); renderWallet(); } }).catch(() => {});
  render();
  refresh();
  setInterval(refresh, 15000);
  setInterval(tick, 1000);
}
boot();
