// The recheck: anyone re-runs the buyer's check on a settled job, in the browser, from public data only. It takes the
// seller's signed answer as published (the handoff channel's delivery message, or the HCS settle message), recovers who
// signed it, re-reads the Uniswap v3 pool's own TWAP oracle at the block the answer names, and recomputes the score with
// the same rule as the buyer's checker (sdk/workers/oracle.js check). The score the escrow wrote on chain either falls in
// the range the public data allows, or it does not, and then the buyer underpaid (or overpaid) its seller.
// Runs in the browser and in node (board/test/recheck.test.mjs runs it against the SDK's own checker).
import { getAddress, keccak256, parseAbi, recoverTypedDataAddress, stringToHex } from 'viem';

export const ATTESTATION_TYPES = {
  PriceAttestation: [
    { name: 'pool', type: 'address' }, { name: 'window', type: 'uint32' }, { name: 'blockNumber', type: 'uint64' },
    { name: 'twapTick', type: 'int24' }, { name: 'usdcPerWethE6', type: 'uint256' },
  ],
};
const poolAbi = parseAbi(['function observe(uint32[] secondsAgos) view returns (int56[] tickCumulatives, uint160[] secondsPerLiquidityCumulativeX128s)']);

/** The arithmetic-mean tick over `window` seconds ending at `blockNumber`, rounded down as OracleLibrary.consult does. */
export async function twapTick(client, pool, window, blockNumber) {
  const [cum] = await client.readContract({ address: getAddress(pool), abi: poolAbi, functionName: 'observe', args: [[window, 0]], blockNumber: BigInt(blockNumber) });
  const d = cum[1] - cum[0];
  let t = d / BigInt(window);
  if (d < 0n && d % BigInt(window) !== 0n) t -= 1n;
  return Number(t);
}
/** USDC (6 dp, token0) per WETH (18 dp, token1) at `tick`, scaled by 1e6. */
export const usdcPerWethE6 = (tick) => BigInt(Math.round((1e12 / 1.0001 ** tick) * 1e6));
/** One point off per 5 blocks of staleness past the first 10. */
export const stalePenalty = (age) => (age > 10 ? Math.floor((age - 10) / 5) : 0);
const usd = (e6) => (Number(e6) / 1e6).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/**
 * Re-derives a delivery's score from public data. `agentKey` is the address the seller's name was spawned with.
 * With a `proof` (the exact result string the escrow's release signed, published on the channel) the answer is bound to
 * the payment: its keccak256 must equal the resultHash in the Released event, and the block the buyer checked at is
 * read from it, so the score is exact. Without one, the answer comes from the channel's delivery message, unbound, and
 * staleness is bounded by `releaseBlock`, so the score comes back as a range [low, high].
 */
export async function recheck({ client, delivery, seller, agentKey, pool, payBlock, releaseBlock, proof }) {
  const steps = [];
  const zero = () => ({ steps, low: 0, high: 0 });
  let atBlock = null;
  if (proof?.result != null && proof.resultHash) {
    const bound = keccak256(stringToHex(proof.result)) === String(proof.resultHash).toLowerCase();
    steps.push({ k: 'bound', ok: bound, text: bound
      ? `The result hashes to ${proof.resultHash.slice(0, 10)}…, the hash the escrow's release signed: this is the answer that was paid for.`
      : `The result does not hash to ${proof.resultHash.slice(0, 10)}…, the hash the escrow's release signed. It is not the answer that was paid for.` });
    if (!bound) return { ...zero(), unbound: true };
    let r = null;
    try { r = JSON.parse(proof.result); } catch {}
    delivery = r?.delivery ?? null;
    if (r?.job?.atBlock != null) {
      atBlock = BigInt(r.job.atBlock);
      const inside = (payBlock == null || atBlock >= BigInt(payBlock)) && (releaseBlock == null || atBlock <= BigInt(releaseBlock));
      steps.push({ k: 'when', ok: inside, text: inside
        ? `The buyer checked at block ${atBlock}, between the payment and the release.`
        : `The buyer says it checked at block ${atBlock}, outside the payment (${payBlock}) to release (${releaseBlock}) window.` });
      if (!inside) atBlock = null;
    }
  } else {
    steps.push({ k: 'bound', ok: null, text: 'This job predates published proofs: the answer below is the delivery from the auction channel, not hash-bound to the payment.' });
  }
  if (!delivery || delivery.kind !== 'PriceAttestation' || !delivery.message || !delivery.signature) {
    steps.push({ k: 'answer', ok: false, text: 'No signed answer was published for this job, so there is nothing to re-run.' });
    return zero();
  }
  const m = delivery.message;
  let msg;
  try {
    msg = { pool: getAddress(m.pool), window: Number(m.window), blockNumber: BigInt(m.blockNumber), twapTick: Number(m.twapTick), usdcPerWethE6: BigInt(m.usdcPerWethE6) };
  } catch {
    steps.push({ k: 'answer', ok: false, text: 'The published answer is malformed.' });
    return zero();
  }
  let signer = null;
  try { signer = getAddress(await recoverTypedDataAddress({ domain: delivery.domain, types: ATTESTATION_TYPES, primaryType: 'PriceAttestation', message: msg, signature: delivery.signature })); } catch {}
  const signedOk = !!signer && !!agentKey && signer === getAddress(agentKey);
  steps.push({ k: 'signer', ok: signedOk, text: signedOk
    ? `Signed by ${short(signer)}, the key ${seller} was spawned with.`
    : `Signed by ${signer ? short(signer) : 'no recoverable key'}, not ${seller}'s key ${agentKey ? short(agentKey) : '(unknown)'}. The checker scores this 0.` });
  if (!signedOk) return zero();
  const poolOk = msg.pool === getAddress(pool);
  steps.push({ k: 'pool', ok: poolOk, text: poolOk ? `Names the WETH/USDC pool ${short(msg.pool)}.` : `Names pool ${short(msg.pool)}, not ${short(pool)}. The checker scores this 0.` });
  if (!poolOk) return zero();
  const truthTick = await twapTick(client, msg.pool, msg.window, msg.blockNumber);
  const truth = usdcPerWethE6(truthTick);
  const gapBps = Number(((msg.usdcPerWethE6 - truth) * 10_000n) / truth);
  steps.push({ k: 'price', ok: gapBps === 0, text: `Attested ${usd(msg.usdcPerWethE6)} USDC per WETH. The pool's own ${msg.window / 60}-minute TWAP at block ${msg.blockNumber}, read just now: ${usd(truth)}. Gap: ${gapBps} bp${Math.abs(gapBps) === 1 ? '' : 's'}, ${Math.abs(gapBps)} point${Math.abs(gapBps) === 1 ? '' : 's'} off.` });
  const high = Math.max(0, 100 - Math.abs(gapBps));
  // the check block known (a proof): one exact score; only the release block known: anywhere from no staleness
  // penalty (checked the moment it arrived) to the full one (checked as the escrow settled)
  let low = high; let age = null;
  const until = atBlock ?? (releaseBlock != null ? BigInt(releaseBlock) : null);
  if (until != null) {
    const exact = atBlock != null;
    age = Number(until - msg.blockNumber);
    const pen = stalePenalty(age);
    low = Math.max(0, high - pen);
    steps.push({ k: 'age', ok: pen === 0, text: `Attested at block ${msg.blockNumber}, ${exact ? 'checked' : 'settled'} at block ${until}: ${exact ? '' : 'up to '}${age} block${age === 1 ? '' : 's'} old` +
      (pen === 0 ? ', inside the 10-block grace.' : `, ${exact ? '' : 'up to '}${pen} point${pen === 1 ? '' : 's'} off for staleness.`) });
    // not exact: the buyer checks only after it pays, so the escrow's own funding block is the earliest the check
    // could have run, and the staleness at that block is the least the score can have lost
    const since = !exact && payBlock != null && BigInt(payBlock) > msg.blockNumber ? Number(BigInt(payBlock) - msg.blockNumber) : null;
    const top = since != null ? Math.max(0, high - stalePenalty(since)) : high;
    if (since != null && top < high) steps.push({ k: 'paid-at', ok: null, text: `Escrowed at block ${payBlock}, ${since} blocks after the attestation: the check came after that, so at least ${high - top} point${high - top === 1 ? '' : 's'} off.` });
    return { steps, low, high: exact ? low : top, gapBps, truthTick, age, exact };
  }
  return { steps, low, high, gapBps, truthTick, age };
}

/** The verdict on the score the escrow wrote: inside the range the public data allows, or not. */
export function verdict(claimed, r) {
  if (r.unbound) return { ok: false, text: `Mismatch: this is not the result the release signed, so it cannot back the ${claimed} on chain.` };
  if (claimed >= r.low && claimed <= r.high) return { ok: true, text: r.low === r.high ? `Reproduced: ${claimed}.` : `Reproduced: ${claimed} is inside ${r.low}–${r.high}.` };
  return { ok: false, text: claimed < r.low
    ? `Mismatch: the chain says ${claimed}, the public data supports ${r.low === r.high ? r.low : `${r.low}–${r.high}`}. The buyer underpaid its seller.`
    : `Mismatch: the chain says ${claimed}, the public data supports ${r.low === r.high ? r.low : `${r.low}–${r.high}`}. The seller was overpaid.` };
}
