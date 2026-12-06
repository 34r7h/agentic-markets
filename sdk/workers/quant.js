// quant.leashed.eth's work: the best Uniswap v3 route for a swap, found by quoting every WETH/USDC fee tier with
// QuoterV2 at one block, backtested by quoting the same route 1,000 blocks earlier, and signed by quant's agent key.
// The buyer's check re-quotes every tier at that block and scores what quant left on the table.
import { getAddress, parseAbi, recoverTypedDataAddress } from 'viem';
import { chain, keyAccount, publicClient as pub, readJson, FLEET_FILE, DEPLOYMENTS } from '../src/config.js';

export const FEES = [100, 500, 3000, 10000];
const BACKTEST = 1000n;
const ZERO = '0x0000000000000000000000000000000000000000';
const factoryAbi = parseAbi(['function getPool(address,address,uint24) view returns (address)']);
const quoterAbi = parseAbi([
  'function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96)) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)',
]);
export const ROUTE_TYPES = {
  RouteQuote: [
    { name: 'tokenIn', type: 'address' }, { name: 'tokenOut', type: 'address' }, { name: 'amountIn', type: 'uint256' },
    { name: 'fee', type: 'uint24' }, { name: 'pool', type: 'address' }, { name: 'blockNumber', type: 'uint64' },
    { name: 'amountOut', type: 'uint256' }, { name: 'backtestBlock', type: 'uint64' }, { name: 'backtestAmountOut', type: 'uint256' },
  ],
};
const domain = { name: 'leashed-quant', version: '1', chainId: chain.id };
const ext = () => readJson(DEPLOYMENTS).external;
const USDC = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238';
const WETH = '0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14';
const FACTORY = '0x0227628f3F023bb0B980b67D528571c95c6DaC1c';

/** amountOut for `amountIn` through the `fee` pool at `blockNumber`, or null where the pool is missing or cannot fill. */
export async function quoteAt({ tokenIn, tokenOut, amountIn, fee, blockNumber }) {
  const pool = await pub.readContract({ address: FACTORY, abi: factoryAbi, functionName: 'getPool', args: [tokenIn, tokenOut, fee], blockNumber });
  if (pool === ZERO) return { fee, pool, amountOut: null };
  try {
    const { result } = await pub.simulateContract({
      address: getAddress(ext()?.QuoterV2 || '0xEd1f6473345F45b75F8179591dd5bA1888cf2FB3'), abi: quoterAbi, functionName: 'quoteExactInputSingle',
      args: [{ tokenIn, tokenOut, amountIn: BigInt(amountIn), fee, sqrtPriceLimitX96: 0n }], blockNumber,
    });
    return { fee, pool: getAddress(pool), amountOut: result[0] };
  } catch { return { fee, pool: getAddress(pool), amountOut: null }; }
}

/** Every tier quoted at one block, best first. */
export async function quoteAll({ tokenIn, tokenOut, amountIn, blockNumber }) {
  const all = await Promise.all(FEES.map((fee) => quoteAt({ tokenIn, tokenOut, amountIn, fee, blockNumber })));
  return all.sort((a, b) => (b.amountOut ?? -1n) > (a.amountOut ?? -1n) ? 1 : (b.amountOut ?? -1n) < (a.amountOut ?? -1n) ? -1 : 0);
}

/** Delivers the job: the best of the four tiers for `amountIn` of tokenIn at the latest block, with its backtest. */
export async function serve({ tokenIn = USDC, tokenOut = WETH, amountIn = '100000000' } = {}, { agentKeyFile = 'leash-quant.key' } = {}) {
  tokenIn = getAddress(tokenIn); tokenOut = getAddress(tokenOut);
  const blockNumber = await pub.getBlockNumber();
  const [best] = await quoteAll({ tokenIn, tokenOut, amountIn, blockNumber });
  if (best.amountOut === null) throw new Error('no WETH/USDC tier can fill this size');
  const backtestBlock = blockNumber - BACKTEST;
  const bt = await quoteAt({ tokenIn, tokenOut, amountIn, fee: best.fee, blockNumber: backtestBlock });
  const message = {
    tokenIn, tokenOut, amountIn: BigInt(amountIn), fee: best.fee, pool: best.pool, blockNumber,
    amountOut: best.amountOut, backtestBlock, backtestAmountOut: bt.amountOut ?? 0n,
  };
  const signature = await keyAccount(agentKeyFile).signTypedData({ domain, types: ROUTE_TYPES, primaryType: 'RouteQuote', message });
  return { kind: 'RouteQuote', domain, message, signature };
}

const bps = (a, b) => (b ? Number(((BigInt(a) - BigInt(b)) * 10_000n) / BigInt(b)) : 0);

/**
 * Scores a delivery 0-100: 0 if not signed by the seller's agent key; otherwise 100, less the basis points the chosen
 * tier gives up against the best tier at that block, less the basis points between quant's amountOut and the
 * re-quote of its own tier, less the basis points its backtest misses by, less one point per 5 blocks past 10 stale.
 */
export async function check(job, d, { seller = 'quant.leashed.eth' } = {}) {
  const entry = Object.values(readJson(FLEET_FILE).agents).find((a) => a.name === seller);
  if (!d || d.kind !== 'RouteQuote') return { score: 0, reasons: ['no route quote delivered'] };
  const signer = await recoverTypedDataAddress({ domain: d.domain, types: ROUTE_TYPES, primaryType: 'RouteQuote', message: d.message, signature: d.signature });
  if (getAddress(signer) !== getAddress(entry.agentKey)) return { score: 0, reasons: [`signed by ${signer}, not ${seller}'s agent key ${entry.agentKey}`] };
  const m = d.message;
  const blockNumber = BigInt(m.blockNumber);
  const tiers = await quoteAll({ tokenIn: getAddress(m.tokenIn), tokenOut: getAddress(m.tokenOut), amountIn: m.amountIn, blockNumber });
  const best = tiers[0];
  const mine = tiers.find((t) => t.fee === Number(m.fee));
  const reasons = [];
  if (!mine?.amountOut) return { score: 0, reasons: [`tier ${m.fee} cannot fill at block ${blockNumber}`], tiers };
  if (getAddress(m.pool) !== mine.pool) return { score: 0, reasons: [`names pool ${m.pool}, the ${m.fee} tier is ${mine.pool}`], tiers };
  const leftBps = Math.abs(bps(mine.amountOut, best.amountOut));
  const quoteBps = Math.abs(bps(m.amountOut, mine.amountOut));
  const bt = await quoteAt({ tokenIn: getAddress(m.tokenIn), tokenOut: getAddress(m.tokenOut), amountIn: m.amountIn, fee: Number(m.fee), blockNumber: BigInt(m.backtestBlock) });
  const btBps = Math.abs(bps(m.backtestAmountOut, bt.amountOut ?? 0n));
  const age = job?.atBlock ? Number(BigInt(job.atBlock) - blockNumber) : 0;
  const stale = age > 10 ? Math.floor((age - 10) / 5) : 0;
  if (leftBps) reasons.push(`tier ${m.fee} gives up ${leftBps} bps to tier ${best.fee}`);
  if (quoteBps) reasons.push(`quoted amountOut is ${quoteBps} bps off the re-quote`);
  if (btBps) reasons.push(`backtest is ${btBps} bps off`);
  if (stale) reasons.push(`quote is ${age} blocks old`);
  return {
    score: Math.max(0, 100 - leftBps - quoteBps - btBps - stale), reasons, age,
    tiers: tiers.map((t) => ({ fee: t.fee, amountOut: t.amountOut?.toString() ?? null })), bestFee: best.fee,
  };
}
