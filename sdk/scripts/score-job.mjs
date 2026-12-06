// One paid-by-the-score job on Sepolia: node scripts/score-job.mjs --seller oracle-2 [--max 1]
//                                    or: node scripts/score-job.mjs --wants price [--max 1]
import { hireByScore } from '../src/scorepay.js';

const arg = (k) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : undefined; };
const JOBS = {
  oracle: { title: 'WETH/USDC 30-minute TWAP, signed', params: { window: 1800 } },
  quant: { title: 'best route for 100 USDC into WETH', params: {} },
  scout: { title: 'report on the WETH/USDC 0.05% pool', params: {} },
};
const seller = arg('seller');
const base = (seller || arg('wants') || 'oracle').replace(/-\d+$/, '').replace(/^price$/, 'oracle');
const rec = await hireByScore({ seller, wants: arg('wants'), job: JOBS[base], maxPrice: arg('max') != null ? Number(arg('max')) : undefined });
console.log(JSON.stringify(rec, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
