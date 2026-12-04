#!/usr/bin/env node
// proofpay-handoff: watch a handoff project and settle its funded tasks on Celo as they are verified.
//   PROOFPAY_ESCROW=0x... PROOFPAY_PRIVATE_KEY=<verifier key> HANDOFF_REQUEST_ID=<project id> proofpay-handoff [--once] [--sign-only]
import { fromEnv } from './config.js';
import { HandoffVerifier } from './handoff.js';

const args = new Set(process.argv.slice(2));
const pp = fromEnv();
if (!pp.account) throw new Error('set PROOFPAY_PRIVATE_KEY to the verifier key named when tasks were funded');
const requestId = process.env.HANDOFF_REQUEST_ID;
if (!requestId) throw new Error('set HANDOFF_REQUEST_ID to the handoff project to watch');
const v = new HandoffVerifier({
  proofpay: pp,
  requestId,
  broker: process.env.HANDOFF_BROKER || 'https://handoff.lol',
  relay: !args.has('--sign-only'),
  defaultScore: Number(process.env.PROOFPAY_DEFAULT_SCORE || 100),
  log: (a) => console.log(JSON.stringify(a, (_, x) => (typeof x === 'bigint' ? x.toString() : x))),
});
const every = Number(process.env.PROOFPAY_POLL_S || 30) * 1000;
console.error(`proofpay-handoff: verifier ${pp.account.address} on ${pp.network} escrow ${pp.escrow}, project ${requestId}`);
do {
  try { await v.sync(); } catch (e) { console.error('sync failed:', e.shortMessage || e.message); }
  if (args.has('--once')) break;
  await new Promise((r) => setTimeout(r, every));
} while (true);
