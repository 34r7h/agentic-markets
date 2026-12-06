// LEASH on Ethereum Sepolia: every address the fleet and the SDK read, in one place.
// Keys live in ~/.config/proofpay-ethglobal (0600) and are read only into variables, never printed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, createWalletClient, getAddress, http } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { sepolia } from 'viem/chains';

export const chain = sepolia;
// Sepolia runs Glamsterdam (EIP-8037 state gas): a BasicAccount clone costs ~77M gas and some nodes cap eth_call at
// 50M. ethpandaops' geth simulates it.
export const RPC_URL = process.env.SEPOLIA_RPC || 'https://rpc.sepolia.ethpandaops.io';

export const SEPOLIA = {
  // ERC-8004 (canonical Sepolia deployments)
  identity: getAddress('0x8004A818BFB912233c491871b3d84c89A494BD9e'),
  reputation: getAddress('0x8004B663056A597Dffe9eCcC1965A193B7388713'),
  // ProofPay verify-then-pay escrow, live and Sourcify-verified
  escrow: getAddress('0xd7bcae625aae167c625d2202adb7d2907903d8de'),
  // ENSv2 on Sepolia (docs.ens.domains deployments; ABIs checked against Sourcify)
  ens: {
    registrar: getAddress('0xf633e7fc17e2bbe0d0965d18ec1821dcb754a3d3'),
    ethRegistry: getAddress('0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4'),
    factory: getAddress('0xda70306c98e97ece36f997a21368e53298572991'),
    resolverImpl: getAddress('0x115eb53f0c60696633855f90b138178fb40b2b2c'),
    userRegistryImpl: getAddress('0x0822d199699f0a9d378617817a1439663234a126'),
    mockUsdc: getAddress('0x240b0316df57887dbbe58b586508b19e633a14aa'),
  },
  // Uniswap v3 on Sepolia
  uniswap: {
    swapRouter02: getAddress('0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E'),
  },
};

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO = path.resolve(HERE, '..', '..');
// blox/ (L1) lives in the repo; LEASH_BLOX_DIR points at another checkout's copy (a fork run, or before L1 merges).
export const BLOX_DIR = process.env.LEASH_BLOX_DIR || path.join(REPO, 'blox');
export const KEY_DIR = process.env.LEASH_KEY_DIR || path.join(os.homedir(), '.config', 'proofpay-ethglobal');

// deployments/sepolia.json belongs to L1 (contracts); the fleet keeps its own file so the two lanes never collide.
export const DEPLOYMENTS = path.join(REPO, 'deployments', 'sepolia.json');
/** The fleet directory on GitHub Pages: each name's agent-endpoint[web] is its card there (?name=). */
export const DIRECTORY_URL = 'https://handoff.lol/app/Henrich/leashed-exchange-directory';
export const FLEET_FILE = process.env.LEASH_FLEET_FILE || path.join(REPO, 'deployments', 'sepolia-fleet.json');

const bigintJson = (_k, v) => (typeof v === 'bigint' ? v.toString() : v);
export const readJson = (f) => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : {});
export function writeJson(f, v) {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, `${JSON.stringify(v, bigintJson, 2)}\n`);
}

/** Loads a key file into an account; never prints it. */
export function keyAccount(name) {
  return privateKeyToAccount(fs.readFileSync(path.join(KEY_DIR, name), 'utf8').trim());
}

/** Loads `name`, creating a fresh key (0600) first if there is none. An existing key is never overwritten. */
export function ensureKey(name) {
  const f = path.join(KEY_DIR, name);
  if (!fs.existsSync(f)) {
    fs.mkdirSync(KEY_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(f, `${generatePrivateKey()}\n`, { mode: 0o600, flag: 'wx' });
  }
  return keyAccount(name);
}

export const publicClient = createPublicClient({ chain, transport: http(RPC_URL) });
export const walletFor = (account) => createWalletClient({ account, chain, transport: http(RPC_URL) });

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Polls until fn() is truthy: a load-balanced node can answer a block behind its own receipt. */
export async function until(fn, label, tries = 30, ms = 2000) {
  for (let i = 0; i < tries; i++) {
    const v = await fn().catch(() => null);
    if (v) return v;
    await sleep(ms);
  }
  throw new Error(`timed out waiting for ${label}`);
}

/** Sends a contract write and waits for a successful receipt. */
export async function send(wallet, { address, abi, functionName, args, value, gas }) {
  const hash = await wallet.writeContract({ address, abi, functionName, args, value, gas });
  const rc = await publicClient.waitForTransactionReceipt({ hash, timeout: 180_000 });
  if (rc.status !== 'success') throw new Error(`${functionName} reverted ${hash}`);
  return rc;
}
