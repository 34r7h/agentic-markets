// The landing page's one script: the leash slider (a labeled simulation using buyer.leashed.eth's live cap) and a
// live Sepolia block number. Calldata is precomputed at build time; the page only posts eth_call and eth_blockNumber.
const D = __LANDING__;
const $ = (id) => document.getElementById(id);
const leash = $('leash');
const stage = leash.querySelector('.stage');
const input = $('amount');
const rope = $('rope');
const reach = $('reach');
const agent = $('agent');
const ghost = $('ghost');
const readout = $('readout');
const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;

const MICRO = 10n ** 12n; // the slider counts millionths of WETH (1e12 wei)
let capMicro = Number(BigInt(D.capWei) / MICRO) || 100;

const fmt = (micro) => `${(micro / 1e6).toFixed(6).replace(/0+$/, '').replace(/\.$/, '')} WETH`;
const fmtWei = (wei) => {
  const s = (Number(wei) / 1e18).toFixed(8).replace(/0+$/, '').replace(/\.$/, '');
  return `${s === '0' ? '0' : s} WETH`;
};

function setText(id, t) { const el = $(id); if (el.textContent !== t) el.textContent = t; }

function draw(v) {
  const max = Number(input.max);
  const W = stage.clientWidth || 1000;
  const px = (t) => 13 + t * (W - 26);
  const vb = (x) => (x / W) * 1000;
  const held = Math.min(v, capMicro);
  const over = v > capMicro;
  const ax = px(held / max);
  const gx = px(v / max);
  agent.style.left = `${ax}px`;
  ghost.style.left = `${gx}px`;
  const a = vb(8);
  const b = vb(ax);
  if (over) {
    rope.setAttribute('d', `M${a} 70 L${b} 70`);
    reach.setAttribute('x1', String(b));
    reach.setAttribute('x2', String(vb(gx)));
  } else {
    const sag = 6 + 46 * Math.max(0, 1 - held / capMicro);
    rope.setAttribute('d', `M${a} 70 Q${(a + b) / 2} ${70 + sag} ${b} 70`);
  }
  leash.classList.toggle('taut', over);
  setText('amt', fmt(v));
  if (v === 0) {
    setText('verdict', 'Nothing to pay.');
    setText('why', 'Drag to have buyer.leashed.eth pay scout.leashed.eth for a job.');
  } else if (!over) {
    setText('verdict', 'Paid alone.');
    setText('why', 'scout.leashed.eth passes all five checks, the swap runs, the escrow is funded. Nobody was woken.');
  } else {
    setText('verdict', 'Held for you.');
    setText('why', `The cap stops it at ${fmt(capMicro)}. The agent files a request instead, and it waits in your console until you tap Approve. It cannot approve the request itself, and it cannot raise the cap.`);
  }
  input.setAttribute('aria-valuetext', `${fmt(v)}: ${$('verdict').textContent}`);
}

function setCap(micro) {
  capMicro = micro;
  input.max = String(micro * 2);
  setText('cap-tag', fmt(micro));
  draw(Number(input.value));
}

// The one authored motion: on load the agent runs past its cap, the leash goes taut, and it is pulled back.
let intro = 0;
function runIntro() {
  const max = Number(input.max);
  const keys = [[0, 0], [900, max * 0.8], [1900, max * 0.8], [2600, max * 0.2]];
  const ease = (t) => 1 - (1 - t) ** 3;
  const t0 = performance.now();
  const step = (now) => {
    const t = now - t0;
    let i = 0;
    while (i < keys.length - 2 && t > keys[i + 1][0]) i++;
    const [ta, va] = keys[i];
    const [tb, vb] = keys[i + 1];
    const k = Math.min(1, Math.max(0, (t - ta) / (tb - ta)));
    const v = Math.round(va + (vb - va) * ease(k));
    input.value = String(v);
    draw(v);
    if (t < keys[keys.length - 1][0]) intro = requestAnimationFrame(step);
    else endIntro();
  };
  intro = requestAnimationFrame(step);
}
function endIntro() {
  cancelAnimationFrame(intro);
  intro = 0;
  readout.setAttribute('aria-live', 'polite');
}

input.addEventListener('input', () => { if (intro) endIntro(); draw(Number(input.value)); });
input.addEventListener('pointerdown', () => { if (intro) endIntro(); });
addEventListener('resize', () => draw(Number(input.value)));

setCap(capMicro);
if (reduced) { input.value = String(Math.round(capMicro * 0.4)); draw(Number(input.value)); endIntro(); }
else { input.value = '0'; draw(0); runIntro(); }

async function rpc(method, params) {
  const r = await fetch(D.rpc, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(8000),
  });
  const j = await r.json();
  if (j.error || typeof j.result !== 'string') throw new Error(j.error?.message || 'no result');
  return j.result;
}

(async () => {
  try {
    const [cap, spent, block] = await Promise.all([
      rpc('eth_call', [D.calls.cap, 'latest']),
      rpc('eth_call', [D.calls.spent, 'latest']),
      rpc('eth_blockNumber', []),
    ]);
    const capWei = BigInt(cap);
    const n = Number(BigInt(block));
    if (capWei > 0n) setCap(Number(capWei / MICRO) || capMicro);
    setText('fine', `A simulation of ${D.payer} paying ${D.payee}. The cap, ${fmtWei(capWei)} a day, was read from Sepolia at block ${n.toLocaleString('en-US')}; ${fmtWei(BigInt(spent))} spent so far today.`);
    setText('block', `Sepolia block ${n.toLocaleString('en-US')}.`);
  } catch {
    setText('fine', `A simulation. Sepolia did not answer, so the cap shown is the one set at deploy: ${fmtWei(BigInt(D.capWei))} a day.`);
  }
})();
