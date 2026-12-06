// oracle-2.leashed.eth's strategy: it sells the same signed WETH/USDC TWAP attestation as oracle, but only at epoch
// blocks, one every 600 blocks (~2h), signed once and resold to every buyer in that epoch. That makes it cheap to run
// and cheap to buy, and as stale as the epoch is old. The buyer scores it with oracle's check, which takes a point
// per 5 blocks of age past 10, so its score falls through each epoch. The check is the buyer's: see checkerFor in
// src/market.js.
import fs from 'node:fs';
import path from 'node:path';
import { chain, keyAccount, publicClient as pub, readJson, DEPLOYMENTS } from '../src/config.js';
import { twapTick, usdcPerWethE6, ATTESTATION_TYPES } from './oracle.js';
import { getAddress } from 'viem';

export const EPOCH = 600n;
const CACHE = path.join(path.dirname(DEPLOYMENTS), 'oracle-2-epochs.json');
const domain = { name: 'leashed-oracle', version: '1', chainId: chain.id };
const big = (_k, v) => (typeof v === 'bigint' ? v.toString() : v);

/** Delivers the attestation for the epoch the latest block is in, signing it only the first time that epoch sells. */
export async function serve({ window = 1800 } = {}, { agentKeyFile = 'leash-oracle-2.key' } = {}) {
  const now = await pub.getBlockNumber();
  const blockNumber = (now / EPOCH) * EPOCH;
  const cache = fs.existsSync(CACHE) ? JSON.parse(fs.readFileSync(CACHE, 'utf8')) : {};
  const key = `${blockNumber}:${window}`;
  if (cache[key]) return cache[key];
  const tick = await twapTick({ window, blockNumber });
  const message = { pool: getAddress(readJson(DEPLOYMENTS).swap.poolAddress), window, blockNumber, twapTick: tick, usdcPerWethE6: usdcPerWethE6(tick) };
  const signature = await keyAccount(agentKeyFile).signTypedData({ domain, types: ATTESTATION_TYPES, primaryType: 'PriceAttestation', message });
  cache[key] = JSON.parse(JSON.stringify({ kind: 'PriceAttestation', domain, message, signature }, big));
  fs.writeFileSync(CACHE, `${JSON.stringify(cache, null, 2)}\n`);
  return cache[key];
}
