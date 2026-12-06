const D = __SITE__;
const $ = (s) => document.querySelector(s);

// The authored moment: the escrow arrives as one block and splits at the score.
const split = $('.split');
if (split) {
  split.style.setProperty('--s', split.dataset.score);
  const go = () => split.classList.add('done');
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) go();
  else requestAnimationFrame(() => setTimeout(go, 650));
}

const tx = (h) => `https://sepolia.etherscan.io/tx/${h}`;
const fmt = (e6) => { const s = (Number(e6) / 1e6).toFixed(6).replace(/0+$/, '').replace(/\.$/, ''); return s; };
const scoreClass = (n) => (n >= 90 ? 'score-hi' : n >= 50 ? 'score-mid' : 'score-lo');
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const seen = new Set();

function row(j, fresh) {
  const tr = el('tr', fresh ? 'fresh' : '');
  const who = el('td', '', j.seller);
  if (D.fired.includes(String(j.agentId))) who.append(' ', el('span', 'fired', 'fired'));
  tr.append(who, el('td', 'r', j.amount), el('td', `r ${scoreClass(Number(j.score))}`, String(j.score)), el('td', 'r', j.paid), el('td', 'r', j.refunded));
  const td = el('td');
  const a = el('a', 'hash', `${j.tx.slice(0, 10)}…`);
  a.href = tx(j.tx);
  td.append(a);
  tr.append(td);
  return tr;
}

const body = $('#rows');
for (const j of D.jobs) { seen.add(j.tx); body.append(row(j, false)); }

// D.rpc is a list: the first answer wins, a 429 or a dead node falls through to the next
async function rpc(method, params) {
  let last;
  for (const url of D.rpc) {
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
      if (!r.ok) throw new Error(`${new URL(url).host} ${r.status}`);
      const j = await r.json();
      if (j.error) throw new Error(j.error.message);
      return j.result;
    } catch (e) { last = e; }
  }
  throw last;
}

async function refresh() {
  const status = $('#status');
  try {
    const logs = await rpc('eth_getLogs', [{ address: D.escrow, topics: [D.topic], fromBlock: '0x' + Number(D.fromBlock).toString(16), toBlock: 'latest' }]);
    let added = 0;
    for (const l of logs) {
      if (seen.has(l.transactionHash)) continue;
      seen.add(l.transactionHash);
      const w = l.data.slice(2).match(/.{64}/g);
      const paid = BigInt('0x' + w[0]); const refunded = BigInt('0x' + w[1]); const score = Number(BigInt('0x' + w[3]));
      const agentId = String(BigInt(l.topics[2]));
      body.prepend(row({ tx: l.transactionHash, agentId, seller: D.names[agentId] || `agent ${agentId}`, score, paid: fmt(paid), refunded: fmt(refunded), amount: fmt(paid + refunded) }, true));
      added++;
    }
    status.textContent = `${seen.size} releases on Sepolia, read from the chain just now${added ? `, ${added} since this page was built` : ''}.`;
  } catch {
    status.textContent = `${seen.size} releases as of the last build. The Sepolia RPC didn't answer just now; every row still links to its transaction.`;
  }
}
refresh();
setInterval(() => { if (!document.hidden) refresh(); }, 30000);
