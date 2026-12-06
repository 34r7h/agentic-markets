// oracle.leashed.eth's work: a signed WETH/USDC price read from the Uniswap v3 pool's own TWAP oracle, and the check a
// buyer runs on it. The check recomputes the TWAP from the pool at the block the attestation names and scores the gap.
import { getAddress, parseAbi, recoverTypedDataAddress } from 'viem';
import { chain, keyAccount, publicClient as pub, readJson, FLEET_FILE, DEPLOYMENTS } from '../src/config.js';

const poolAbi = parseAbi([
  'function observe(uint32[] secondsAgos) view returns (int56[] tickCumulatives, uint160[] secondsPerLiquidityCumulativeX128s)',
  'function token0() view returns (address)',
]);
export const ATTESTATION_TYPES = {
  PriceAttestation: [
    { name: 'pool', type: 'address' }, { name: 'window', type: 'uint32' }, { name: 'blockNumber', type: 'uint64' },
    { name: 'twapTick', type: 'int24' }, { name: 'usdcPerWethE6', type: 'uint256' },
  ],
};
const domain = { name: 'leashed-oracle', version: '1', chainId: chain.id };
const pool = () => getAddress(readJson(DEPLOYMENTS).swap.poolAddress);

/** The arithmetic-mean tick over `window` seconds ending at `blockNumber`, read from the pool itself. */
export async function twapTick({ window, blockNumber }) {
  const [cum] = await pub.readContract({ address: pool(), abi: poolAbi, functionName: 'observe', args: [[window, 0]], blockNumber });
  const d = cum[1] - cum[0];
  let t = d / BigInt(window);
  if (d < 0n && d % BigInt(window) !== 0n) t -= 1n; // round toward negative infinity, as OracleLibrary.consult does
  return Number(t);
}

/** USDC (6 dp, token0) per WETH (18 dp, token1) at `tick`, scaled by 1e6. */
export const usdcPerWethE6 = (tick) => BigInt(Math.round((1e12 / 1.0001 ** tick) * 1e6));

/** Delivers the job: the TWAP over `window` seconds at the latest block, signed by oracle's agent key. */
export async function serve({ window = 1800 } = {}, { agentKeyFile = 'leash-oracle.key' } = {}) {
  const blockNumber = await pub.getBlockNumber();
  const tick = await twapTick({ window, blockNumber });
  const message = { pool: pool(), window, blockNumber, twapTick: tick, usdcPerWethE6: usdcPerWethE6(tick) };
  const signature = await keyAccount(agentKeyFile).signTypedData({ domain, types: ATTESTATION_TYPES, primaryType: 'PriceAttestation', message });
  return { kind: 'PriceAttestation', domain, message, signature };
}

/**
 * Scores a delivery 0-100: 0 if it is not signed by the seller's own agent key or names another pool; otherwise
 * 100 less one point per basis point between the attested price and the pool's TWAP recomputed at that block, less
 * one point per 5 blocks of staleness past 10 against the job's deadline block.
 */
export async function check(job, d, { seller = 'oracle.leashed.eth' } = {}) {
  const fleet = readJson(FLEET_FILE).agents;
  const entry = Object.values(fleet).find((a) => a.name === seller);
  const reasons = [];
  if (!d || d.kind !== 'PriceAttestation') return { score: 0, reasons: ['no attestation delivered'] };
  const signer = await recoverTypedDataAddress({ domain: d.domain, types: ATTESTATION_TYPES, primaryType: 'PriceAttestation', message: d.message, signature: d.signature });
  if (getAddress(signer) !== getAddress(entry.agentKey)) return { score: 0, reasons: [`signed by ${signer}, not ${seller}'s agent key ${entry.agentKey}`] };
  if (getAddress(d.message.pool) !== pool()) return { score: 0, reasons: [`names pool ${d.message.pool}, not ${pool()}`] };
  const truth = await twapTick({ window: Number(d.message.window), blockNumber: BigInt(d.message.blockNumber) });
  const truthPrice = usdcPerWethE6(truth);
  const gapBps = Number(((BigInt(d.message.usdcPerWethE6) - truthPrice) * 10_000n) / truthPrice);
  const absBps = Math.abs(gapBps);
  const age = job?.atBlock ? Number(BigInt(job.atBlock) - BigInt(d.message.blockNumber)) : 0;
  const stalePenalty = age > 10 ? Math.floor((age - 10) / 5) : 0;
  if (absBps) reasons.push(`attested price is ${gapBps} bps from the pool TWAP`);
  if (stalePenalty) reasons.push(`attestation is ${age} blocks old`);
  return { score: Math.max(0, 100 - absBps - stalePenalty), truthTick: truth, attestedTick: d.message.twapTick, gapBps, age, reasons };
}
