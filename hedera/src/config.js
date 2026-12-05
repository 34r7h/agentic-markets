// Hedera testnet (chain 296) through the hashio JSON-RPC relay, the mirror node, and the LEASH contracts as deployed
// by scripts/deploy.mjs into deployments/hedera.json. Keys live in ~/.config/proofpay-ethglobal/hedera-*.key only.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, createWalletClient, defineChain, http, getAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.join(HERE, '..', '..');
export const DEPLOYMENTS = path.join(ROOT, 'deployments', 'hedera.json');
export const ARTIFACTS = path.join(ROOT, 'contracts', 'out');

export const RPC = process.env.HEDERA_RPC || 'https://testnet.hashio.io/api';
export const MIRROR = process.env.HEDERA_MIRROR || 'https://testnet.mirrornode.hedera.com/api/v1';
export const HASHSCAN = 'https://hashscan.io/testnet';
export const chain = defineChain({
  id: 296, name: 'Hedera Testnet', nativeCurrency: { name: 'HBAR', symbol: 'HBAR', decimals: 18 },
  rpcUrls: { default: { http: [RPC] } }, blockExplorers: { default: { name: 'HashScan', url: HASHSCAN } },
});
export const publicClient = createPublicClient({ chain, transport: http(RPC, { retryCount: 4, retryDelay: 1500 }) });

// SaucerSwap V2 and tokens on testnet (docs.saucerswap.finance, mirror node)
export const ROUTER = getAddress('0x0000000000000000000000000000000000159398'); // SwapRouter 0.0.1414040
export const QUOTER = getAddress('0x00000000000000000000000000000000001535b2'); // QuoterV2 0.0.1390002
export const WHBAR_CONTRACT = getAddress('0x0000000000000000000000000000000000003ad1'); // 0.0.15057, deposit() payable
export const WHBAR = getAddress('0x0000000000000000000000000000000000003ad2'); // HTS 0.0.15058, 8 decimals
export const SAUCE = getAddress('0x0000000000000000000000000000000000120f46'); // HTS 0.0.1183558, 6 decimals
export const POOL_FEE = 3000; // the WHBAR/SAUCE 0.30% pool
// ERC-8004 on Hedera testnet, at the same addresses as on Sepolia
export const IDENTITY = getAddress('0x8004A818BFB912233c491871b3d84c89A494BD9e');
export const REPUTATION = getAddress('0x8004B663056A597Dffe9eCcC1965A193B7388713');

export const TOKENS = {
  [WHBAR]: { symbol: 'WHBAR', decimals: 8, id: '0.0.15058' },
  [SAUCE]: { symbol: 'SAUCE', decimals: 6, id: '0.0.1183558' },
};

const KEYDIR = path.join(os.homedir(), '.config', 'proofpay-ethglobal');
export const keyFile = (role) => path.join(KEYDIR, `hedera-${role}.key`); // role: operator (the owner) | agent
export function readKey(role) {
  const k = fs.readFileSync(keyFile(role), 'utf8').trim();
  return k.startsWith('0x') ? k : `0x${k}`;
}
export const evmAccount = (role) => privateKeyToAccount(readKey(role));
export const walletFor = (role) => createWalletClient({ account: evmAccount(role), chain, transport: http(RPC, { retryCount: 2 }) });

export function readDeployments() {
  try { return JSON.parse(fs.readFileSync(DEPLOYMENTS, 'utf8')); } catch { return {}; }
}
export function writeDeployments(patch) {
  const d = { ...readDeployments(), ...patch, updatedAt: new Date().toISOString() };
  fs.mkdirSync(path.dirname(DEPLOYMENTS), { recursive: true });
  fs.writeFileSync(DEPLOYMENTS, `${JSON.stringify(d, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2)}\n`);
  return d;
}
export const artifact = (name) => JSON.parse(fs.readFileSync(path.join(ARTIFACTS, `${name}.sol`, `${name}.json`), 'utf8'));
export const abiOf = (name) => artifact(name).abi;

export const txLink = (hash) => `${HASHSCAN}/transaction/${hash}`;
export const contractLink = (addr) => `${HASHSCAN}/contract/${addr}`;
export const topicLink = (id) => `${HASHSCAN}/topic/${id}`;

/** The Hedera account id (0.0.x) behind an EVM address, from the mirror node; null if it has none yet. */
export async function accountIdOf(evm) {
  const r = await fetch(`${MIRROR}/accounts/${evm}`);
  if (!r.ok) return null;
  return (await r.json()).account || null;
}
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
