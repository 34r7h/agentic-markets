// Shared plumbing for the LEASH-on-Tachi scripts. Keys are read into variables and never printed or logged:
// only public keys and addresses leave this module.
import { readFileSync, writeFileSync, existsSync, mkdirSync, openSync, closeSync, writeSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { schnorr } from "@noble/curves/secp256k1";
import * as bip39 from "bip39";
import { BIP32Factory } from "bip32";
import * as ecc from "tiny-secp256k1";
import * as bitcoin from "bitcoinjs-lib";
import {
  TachiClient,
  buildDeployTx,
  buildCallTx,
  signEVMTx,
  evmTxHash,
  evmTxHex,
  maxGasFeeSats,
  evmAddressFromPubKey,
  contractAddress,
  MAX_GAS_PER_EVM_CALL,
  EVM_CHAIN_ID,
} from "@tachibtc/tachi-sdk-ts";
import { decodeErrorResult, encodeFunctionData, decodeFunctionResult, encodeDeployData } from "viem";

export const RPC = process.env.TACHI_RPC || "https://rpc-signet.tachibtc.com";
export const EXPLORER = "https://signet.tachibtcscan.com";
export const CHAIN = "tachi-signet-1";
export const KEY_DIR = join(homedir(), ".config", "proofpay-ethglobal");
export const OWNER_KEY = join(KEY_DIR, "tachi-signet.key"); // BIP-39 mnemonic; the key is m/84'/1'/0'/0/0
export const AGENT_KEY = join(KEY_DIR, "tachi-signet-agent.key"); // raw 32-byte secp256k1 key, hex
export const OWNER_PATH = "m/84'/1'/0'/0/0";

const HERE = dirname(fileURLToPath(import.meta.url));
export const ROOT = join(HERE, "..");
export const DEPLOYMENTS = join(ROOT, "deployments", "tachi-signet.json");
export const STATE_DIR = join(HERE, "state"); // gitignored: signed deposit bytes and vault records, no keys
const OUT = join(ROOT, "contracts", "out-tachi");

export const client = new TachiClient({ baseUrl: RPC, timeoutMs: 30_000 });
export { EVM_CHAIN_ID, MAX_GAS_PER_EVM_CALL, contractAddress };

const bip32 = BIP32Factory(ecc);
const hex = (b) => Buffer.from(b).toString("hex");

// ------------------------------------------------------------------ keys

/** Write `content` to `path` with mode 600, failing if the file exists. */
export function writeSecretOnce(path, content) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const fd = openSync(path, "wx", 0o600); // throws EEXIST rather than overwrite
  try {
    writeSync(fd, content);
  } finally {
    closeSync(fd);
  }
  chmodSync(path, 0o600);
}

/** A signer with public fields only exposed; the private key stays in this closure. */
function makeSigner(priv, extra = {}) {
  const xonly = schnorr.getPublicKey(priv); // BIP-340 x-only public key
  const evm = evmAddressFromPubKey(xonly);
  return Object.freeze({
    xonly: hex(xonly),
    evm,
    tachiAddress: p2trUntweaked(xonly),
    sign: (sigHash) => schnorr.sign(sigHash, priv),
    // The bitcoinjs-style signer the Taurus SDK's signTachiTx takes (BIP-340 over the TachiTx sighash).
    taproot: Object.freeze({ publicKey: Buffer.from(xonly), signSchnorr: (h) => Buffer.from(schnorr.sign(h, priv)) }),
    ...extra,
  });
}

/** The P2TR address whose output key is `xonly` itself: what Tachi decodes back to the VTXO owner key. */
export function p2trUntweaked(xonly) {
  return bitcoin.address.toBech32(Buffer.from(xonly), 1, bitcoin.networks.testnet.bech32); // witness v1, bech32m
}

export function loadOwner() {
  const mnemonic = readFileSync(OWNER_KEY, "utf8").trim();
  if (!bip39.validateMnemonic(mnemonic)) throw new Error(`${OWNER_KEY} is not a BIP-39 mnemonic`);
  const node = bip32.fromSeed(bip39.mnemonicToSeedSync(mnemonic), bitcoin.networks.testnet).derivePath(OWNER_PATH);
  const l1 = bitcoin.payments.p2wpkh({ pubkey: Buffer.from(node.publicKey), network: bitcoin.networks.testnet }).address;
  const signer = makeSigner(Uint8Array.from(node.privateKey), {
    role: "owner",
    path: OWNER_PATH,
    l1Address: l1,
    compressed: hex(node.publicKey),
    // Only deposit.mjs needs the seed (the Taurus wallet aggregator signs the L1 vault deposit with it).
    withMnemonic: (fn) => fn(mnemonic),
  });
  return signer;
}

export function loadAgent() {
  const raw = readFileSync(AGENT_KEY, "utf8").trim();
  if (!/^[0-9a-f]{64}$/i.test(raw)) throw new Error(`${AGENT_KEY} is not a 32-byte hex key`);
  const priv = Uint8Array.from(Buffer.from(raw, "hex"));
  if (!ecc.isPrivate(priv)) throw new Error(`${AGENT_KEY} is not a valid secp256k1 key`);
  return makeSigner(priv, { role: "agent" });
}

export function newMnemonic() {
  return bip39.generateMnemonic(256);
}

export function newRawKey() {
  for (;;) {
    const k = schnorr.utils.randomPrivateKey();
    if (ecc.isPrivate(k)) return hex(k);
  }
}

// ------------------------------------------------------------------ artifacts

export function artifact(name) {
  const a = JSON.parse(readFileSync(join(OUT, `${name}.sol`, `${name}.json`), "utf8"));
  const evmVersion = a.metadata?.settings?.evmVersion;
  if (evmVersion !== "cancun") throw new Error(`${name} was built for ${evmVersion}, not cancun: run FOUNDRY_PROFILE=tachi forge build`);
  return { abi: a.abi, bytecode: a.bytecode.object };
}

export const ABIS = () => ({ leash: artifact("LeashLite").abi, token: artifact("LeashTestToken").abi });

export function initCode(name, args) {
  const { abi, bytecode } = artifact(name);
  return encodeDeployData({ abi, bytecode, args });
}

export const encode = (abi, functionName, args = []) => encodeFunctionData({ abi, functionName, args });

// ------------------------------------------------------------------ reads

export async function vtxosOf(xonly) {
  const r = await client.getAddressVtxos(xonly);
  return (r.vtxos || []).filter((v) => !v.spent && !v.locked);
}

export async function balanceOf(xonly) {
  return (await vtxosOf(xonly)).reduce((s, v) => s + BigInt(v.amount), 0n);
}

/** Read a view function through /tachi_evmCall (nothing is committed). */
export async function read(abi, to, functionName, args = [], from) {
  const r = await client.evmCall({ from, to, data: encode(abi, functionName, args) });
  if (r.status !== 1) throw new Error(`${functionName} reverted: ${r.error || r.return_data}`);
  return decodeFunctionResult({ abi, functionName, data: r.return_data });
}

/** Simulate a call or deploy; answers { ok, gasUsed, error } with a custom error decoded against `abi`. */
export async function simulate({ from, to, data, abi }) {
  const r = await client.evmCall({ from, to, data, gas: Number(MAX_GAS_PER_EVM_CALL) });
  return { ok: r.status === 1, gasUsed: r.gas_used, error: r.status === 1 ? null : decodeRevert(abi, r), raw: r };
}

export function decodeRevert(abi, r) {
  const data = r.return_data && r.return_data !== "0x" ? r.return_data : null;
  if (data && abi) {
    try {
      const e = decodeErrorResult({ abi, data });
      return `${e.errorName}(${(e.args || []).map(String).join(", ")})`;
    } catch {}
  }
  return r.error || data || "reverted";
}

// ------------------------------------------------------------------ writes

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The gas limit to sign: the simulated use plus 25% and 10k, capped at Tachi's 1M; `fixed` overrides. */
export function gasLimitFor(gasUsed, fixed) {
  if (fixed) return BigInt(fixed);
  const g = BigInt(Math.ceil(gasUsed * 1.25)) + 10_000n;
  return g > MAX_GAS_PER_EVM_CALL ? MAX_GAS_PER_EVM_CALL : g;
}

/**
 * Build, sign, broadcast and wait for one TxDeploy/TxCall from `signer`.
 * Spends the signer's free VTXOs to cover `extraOutputs` + the max gas fee, returns change to the signer, and answers
 * { hash, receipt, feeReservedSats, explorer }. Never retries with a re-signed tx: an unknown outcome is thrown.
 */
export async function sendEvm({ signer, to, data, gasLimit, extraOutputs = [] }) {
  const gasPrice = 1n; // millisats per gas, the daemon's minimum
  const reserve = maxGasFeeSats({ gasLimit, gasPrice });
  const extra = extraOutputs.reduce((s, o) => s + o.amount, 0n);
  const need = reserve + extra;
  const free = (await vtxosOf(signer.xonly)).sort((a, b) => b.amount - a.amount);
  const inputs = [];
  let have = 0n;
  for (const v of free) {
    if (have >= need) break;
    inputs.push(v.id);
    have += BigInt(v.amount);
  }
  if (have < need) throw new Error(`${signer.role} ${signer.xonly} holds ${have} free sats, needs ${need} (gas reserve ${reserve} + outputs ${extra})`);
  const outputs = [...extraOutputs.map((o) => ({ owner: o.owner, amount: o.amount }))];
  if (have > need) outputs.push({ owner: signer.xonly, amount: have - need });
  const nonce = await client.getEvmNonce(signer.xonly);
  const common = { inputs, outputs, pubKey: signer.xonly, nonce, gasLimit, gasPrice };
  const unsigned = to ? buildCallTx({ ...common, to, data }) : buildDeployTx({ ...common, initCode: data });
  const tx = await signEVMTx(unsigned, signer.sign);
  const hash = await evmTxHash(tx);
  const res = await client.sendEvmTx(tx);
  const code = res?.result?.code ?? 0;
  if (code !== 0) throw new Error(`broadcast refused (code ${code}): ${res?.result?.log || JSON.stringify(res?.result)}`);
  const receipt = await waitReceipt(hash);
  // The next tx must see this one's change and refund VTXOs: wait until the spent inputs are gone.
  for (let i = 0; i < 30; i++) {
    const ids = new Set((await vtxosOf(signer.xonly)).map((v) => v.id));
    if (!inputs.some((id) => ids.has(id))) break;
    await sleep(1000);
  }
  return { hash, receipt, nonce: Number(nonce), gasLimit: Number(gasLimit), feeReservedSats: Number(reserve), explorer: txLink(hash) };
}

export async function waitReceipt(hash, timeoutMs = 120_000) {
  const t0 = Date.now();
  for (;;) {
    try {
      return await client.getEvmReceipt(hash);
    } catch (e) {
      if (Date.now() - t0 > timeoutMs) throw new Error(`no receipt for ${hash} after ${timeoutMs / 1000}s: ${e.message}`);
      await sleep(2000);
    }
  }
}

export const txLink = (hash) => `${EXPLORER}/tx/${hash.replace(/^0x/, "")}`;

/** Sign a tx and ask the daemon to decode it (POST /tachi_txDecode): nothing is broadcast. */
export async function decodeOnly({ signer, to, data, gasLimit, inputs, outputs = [] }) {
  const nonce = await client.getEvmNonce(signer.xonly);
  const common = { inputs, outputs, pubKey: signer.xonly, nonce, gasLimit, gasPrice: 1n };
  const unsigned = to ? buildCallTx({ ...common, to, data }) : buildDeployTx({ ...common, initCode: data });
  const tx = await signEVMTx(unsigned, signer.sign);
  return { hash: await evmTxHash(tx), decoded: await client.decodeTransaction(evmTxHex(tx)), reserve: maxGasFeeSats({ gasLimit, gasPrice: 1n }) };
}

// ------------------------------------------------------------------ deployments JSON

export function loadDeployments() {
  return existsSync(DEPLOYMENTS) ? JSON.parse(readFileSync(DEPLOYMENTS, "utf8")) : null;
}

export function saveDeployments(d) {
  mkdirSync(dirname(DEPLOYMENTS), { recursive: true });
  writeFileSync(DEPLOYMENTS, JSON.stringify(d, (k, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n");
}

export function txRecord(label, sent, extra = {}) {
  const r = sent.receipt;
  return {
    step: label,
    hash: sent.hash,
    explorer: sent.explorer,
    status: r.status,
    gasUsed: r.gas_used,
    gasLimit: sent.gasLimit,
    feeReservedSats: sent.feeReservedSats,
    ...(r.contract_address ? { contractAddress: r.contract_address } : {}),
    ...(r.error ? { error: r.error } : {}),
    ...extra,
  };
}
