// scout.leashed.eth's work: a signed report on a Uniswap v3 pool at one block — its fee tier, price tick, in-range
// liquidity, and the last day of swaps (count and USDC volume) read from the pool's own Swap logs. The buyer's check
// recomputes every field at the block the report names and scores each one it got wrong.
import { getAddress, parseAbi, parseAbiItem, recoverTypedDataAddress } from 'viem';
import { chain, keyAccount, publicClient as pub, readJson, FLEET_FILE, DEPLOYMENTS } from '../src/config.js';

const DAY = 7200n; // ~24h of 12s Sepolia blocks
const CHUNK = 2000n;
const poolAbi = parseAbi([
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)',
  'function liquidity() view returns (uint128)',
  'function fee() view returns (uint24)',
  'function token0() view returns (address)',
]);
const swapEvent = parseAbiItem('event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)');
export const REPORT_TYPES = {
  PoolReport: [
    { name: 'pool', type: 'address' }, { name: 'blockNumber', type: 'uint64' }, { name: 'fee', type: 'uint24' },
    { name: 'tick', type: 'int24' }, { name: 'liquidity', type: 'uint128' }, { name: 'fromBlock', type: 'uint64' },
    { name: 'swaps', type: 'uint32' }, { name: 'volumeToken0', type: 'uint256' },
  ],
};
const domain = { name: 'leashed-scout', version: '1', chainId: chain.id };
const defaultPool = () => getAddress(readJson(DEPLOYMENTS).swap.poolAddress);

/** The pool's state at `blockNumber` and its swaps in (fromBlock, blockNumber]. */
export async function read({ pool, blockNumber, fromBlock }) {
  const at = { address: pool, abi: poolAbi, blockNumber };
  const [slot0, liquidity, fee] = await Promise.all([
    pub.readContract({ ...at, functionName: 'slot0' }), pub.readContract({ ...at, functionName: 'liquidity' }), pub.readContract({ ...at, functionName: 'fee' }),
  ]);
  let swaps = 0; let volume = 0n;
  for (let b = fromBlock + 1n; b <= blockNumber; b += CHUNK) {
    const to = b + CHUNK - 1n > blockNumber ? blockNumber : b + CHUNK - 1n;
    for (const l of await pub.getLogs({ address: pool, event: swapEvent, fromBlock: b, toBlock: to })) {
      swaps += 1; volume += l.args.amount0 < 0n ? -l.args.amount0 : l.args.amount0;
    }
  }
  return { fee: Number(fee), tick: Number(slot0[1]), liquidity, swaps, volumeToken0: volume };
}

/** Delivers the job: the report on `pool` at the latest block, over the last day, signed by scout's agent key. */
export async function serve({ pool } = {}, { agentKeyFile = 'leash-scout.key' } = {}) {
  pool = getAddress(pool || defaultPool());
  const blockNumber = await pub.getBlockNumber();
  const fromBlock = blockNumber - DAY;
  const r = await read({ pool, blockNumber, fromBlock });
  const message = { pool, blockNumber, fromBlock, ...r };
  const signature = await keyAccount(agentKeyFile).signTypedData({ domain, types: REPORT_TYPES, primaryType: 'PoolReport', message });
  return { kind: 'PoolReport', domain, message, signature };
}

/**
 * Scores a delivery 0-100: 0 if not signed by the seller's agent key or not about the pool the job named; otherwise
 * 25 points each for the fee tier and the tick, and for the liquidity and the day's swaps, less the basis points each
 * misses by (liquidity, swap count and volume), less one point per 5 blocks past 10 stale.
 */
export async function check(job, d, { seller = 'scout.leashed.eth' } = {}) {
  const entry = Object.values(readJson(FLEET_FILE).agents).find((a) => a.name === seller);
  if (!d || d.kind !== 'PoolReport') return { score: 0, reasons: ['no pool report delivered'] };
  const signer = await recoverTypedDataAddress({ domain: d.domain, types: REPORT_TYPES, primaryType: 'PoolReport', message: d.message, signature: d.signature });
  if (getAddress(signer) !== getAddress(entry.agentKey)) return { score: 0, reasons: [`signed by ${signer}, not ${seller}'s agent key ${entry.agentKey}`] };
  const m = d.message;
  const want = getAddress(job?.params?.pool || defaultPool());
  if (getAddress(m.pool) !== want) return { score: 0, reasons: [`reports on ${m.pool}, the job named ${want}`] };
  if (BigInt(m.blockNumber) - BigInt(m.fromBlock) !== DAY) return { score: 0, reasons: [`covers ${BigInt(m.blockNumber) - BigInt(m.fromBlock)} blocks, not a day (${DAY})`] };
  const t = await read({ pool: want, blockNumber: BigInt(m.blockNumber), fromBlock: BigInt(m.fromBlock) });
  const off = (a, b) => (BigInt(b) === 0n ? (BigInt(a) === 0n ? 0 : 25) : Math.min(25, Math.abs(Number(((BigInt(a) - BigInt(b)) * 10_000n) / BigInt(b)))));
  const reasons = [];
  let score = 100;
  if (Number(m.fee) !== t.fee) { score -= 25; reasons.push(`fee ${m.fee}, the pool's is ${t.fee}`); }
  if (Number(m.tick) !== t.tick) { score -= 25; reasons.push(`tick ${m.tick}, the pool's was ${t.tick}`); }
  const lq = off(m.liquidity, t.liquidity); if (lq) { score -= lq; reasons.push(`liquidity ${lq} bps off`); }
  const sw = Math.max(off(m.swaps, t.swaps), off(m.volumeToken0, t.volumeToken0));
  if (sw) { score -= sw; reasons.push(`day's swaps ${m.swaps} (pool: ${t.swaps}), volume ${sw} bps off`); }
  const age = job?.atBlock ? Number(BigInt(job.atBlock) - BigInt(m.blockNumber)) : 0;
  const stale = age > 10 ? Math.floor((age - 10) / 5) : 0;
  if (stale) { score -= stale; reasons.push(`report is ${age} blocks old`); }
  return { score: Math.max(0, score), reasons, age, truth: { ...t, liquidity: t.liquidity.toString(), volumeToken0: t.volumeToken0.toString() } };
}
