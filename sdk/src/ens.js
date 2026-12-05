// ENS agent names for ProofPay: name an ERC-8004 agent with ENS and refuse to pay a name unless the name and the
// agent vouch for each other.
//
//   ENSIP-25  agent-registration[<ERC-7930 registry>][<agentId>] = "1"  (the name owner attests the agent entry)
//   ENSIP-26  agent-context (here: JSON listing the agent's registrations), agent-endpoint[mcp|a2a|web]
//   ENSIP-31  payment-preference (ENSIP-24 data): ERC-7930 assets in order of chain preference
//   ERC-8004  the agent's registration file lists { name: "ENS", endpoint: <name> } in its services
import {
  bytesToHex, decodeFunctionResult, encodeFunctionData, getAddress, hexToBytes, isAddress, namehash, parseAbi, toHex,
} from 'viem';
import { normalize, packetToBytes } from 'viem/ens';

// ------------------------------------------------------------------ ERC-7930 interoperable addresses

/**
 * ERC-7930 (v1) interoperable address for an EVM chain: 0x0001 | 0x0000 (eip155) | len | chainRef | len | address.
 * Pass no address for a bare chain identifier (ENSIP-31: the chain's native asset).
 */
export function erc7930(chainId, address) {
  let ref = BigInt(chainId).toString(16);
  if (ref.length % 2) ref = `0${ref}`;
  const addr = address ? getAddress(address).slice(2).toLowerCase() : '';
  const len = (n) => n.toString(16).padStart(2, '0');
  return `0x00010000${len(ref.length / 2)}${ref}${len(addr.length / 2)}${addr}`;
}

/** Parses a concatenation of ERC-7930 v1 EVM addresses. Throws on any malformed entry (ENSIP-31: ignore the record). */
export function parseErc7930List(hex) {
  const b = hexToBytes(hex || '0x');
  const out = [];
  let i = 0;
  while (i < b.length) {
    if (b.length - i < 6) throw new Error('truncated ERC-7930 entry');
    const version = (b[i] << 8) | b[i + 1];
    const chainType = (b[i + 2] << 8) | b[i + 3];
    if (version !== 1) throw new Error(`unsupported ERC-7930 version ${version}`);
    const refLen = b[i + 4];
    if (i + 6 + refLen > b.length) throw new Error('truncated chain reference');
    const ref = b.slice(i + 5, i + 5 + refLen);
    const addrLen = b[i + 5 + refLen];
    const start = i + 6 + refLen;
    if (start + addrLen > b.length) throw new Error('truncated address');
    const addr = b.slice(start, start + addrLen);
    if (chainType !== 0) throw new Error(`non-EVM chain type ${chainType}`);
    if (addrLen !== 0 && addrLen !== 20) throw new Error(`bad EVM address length ${addrLen}`);
    out.push({
      chainId: refLen ? BigInt(bytesToHex(ref)) : null,
      address: addrLen ? getAddress(bytesToHex(addr)) : null,
    });
    i = start + addrLen;
  }
  return out;
}

/** CAIP-10 style registry id used in ERC-8004 registration files: eip155:<chainId>:<address>. */
export const caip10 = (chainId, address) => `eip155:${BigInt(chainId)}:${getAddress(address)}`;

/** ENSIP-25 text key for one agent entry. */
export function agentRegistrationKey(chainId, registry, agentId) {
  const id = String(agentId);
  if (/[[\]]/.test(id)) throw new Error('agentId must not contain [ or ]');
  return `agent-registration[${erc7930(chainId, registry)}][${id}]`;
}

// ------------------------------------------------------------------ writing records (ENSv2 Permissioned Resolver)

export const permissionedResolverAbi = parseAbi([
  'function setText(bytes name, string key, string value)',
  'function setAddress(bytes name, uint256 coinType, bytes addressBytes)',
  'function setData(bytes name, string key, bytes value)',
  'function multicall(bytes[] calls) returns (bytes[])',
]);

export const dnsEncode = (name) => toHex(packetToBytes(normalize(name)));

/**
 * The records that name an agent: ENSIP-25 attestation, ENSIP-26 context and endpoints, ENSIP-31 payment
 * preference, and the ETH address (the agent's payee). Returns { texts, data, address }.
 */
export function agentRecords({ chainId, registry, agentId, name, description, payee, endpoints = {}, paymentPreference = [] }) {
  const context = {
    type: 'proofpay-agent-context-v1',
    name,
    description,
    registrations: [{ agentRegistry: caip10(chainId, registry), agentId: String(agentId) }],
    payment: 'Pay through ProofPay: verify-then-pay escrow; payment-preference lists accepted assets.',
  };
  const texts = {
    [agentRegistrationKey(chainId, registry, agentId)]: '1',
    'agent-context': JSON.stringify(context),
  };
  for (const [proto, url] of Object.entries(endpoints)) if (url) texts[`agent-endpoint[${proto}]`] = url;
  if (description) texts.description = description;
  const pref = paymentPreference.map((p) => erc7930(p.chainId, p.address)).map((h) => h.slice(2)).join('');
  return { texts, data: { 'payment-preference': `0x${pref}` }, address: payee ? getAddress(payee) : undefined };
}

/** Encoded resolver calls (for multicall) that write agentRecords() to `name`. */
export function recordCalls(name, { texts = {}, data = {}, address }) {
  const n = dnsEncode(name);
  const calls = [];
  if (address) calls.push(encodeFunctionData({ abi: permissionedResolverAbi, functionName: 'setAddress', args: [n, 60n, address] }));
  for (const [k, v] of Object.entries(texts)) calls.push(encodeFunctionData({ abi: permissionedResolverAbi, functionName: 'setText', args: [n, k, v] }));
  for (const [k, v] of Object.entries(data)) calls.push(encodeFunctionData({ abi: permissionedResolverAbi, functionName: 'setData', args: [n, k, v] }));
  return calls;
}

// ------------------------------------------------------------------ reading

const universalResolverAbi = parseAbi(['function resolve(bytes name, bytes data) view returns (bytes, address)']);
const dataAbi = parseAbi(['function data(bytes32 node, string key) view returns (bytes)']);

/** ENSIP-24 data record through the Universal Resolver. Returns '0x' when absent. */
export async function getEnsData(client, name, key) {
  const ur = client.chain?.contracts?.ensUniversalResolver?.address;
  if (!ur) throw new Error('client chain has no ENS Universal Resolver');
  const norm = normalize(name);
  const call = encodeFunctionData({ abi: dataAbi, functionName: 'data', args: [namehash(norm), key] });
  try {
    const [res] = await client.readContract({ address: ur, abi: universalResolverAbi, functionName: 'resolve', args: [dnsEncode(norm), call] });
    return decodeFunctionResult({ abi: dataAbi, functionName: 'data', data: res });
  } catch {
    return '0x';
  }
}

// base64 → UTF-8 text in Node and in browsers.
const b64utf8 = (b64) => (typeof Buffer !== 'undefined'
  ? Buffer.from(b64, 'base64').toString('utf8')
  : new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))));

/** Reads an ERC-8004 registration file from a tokenURI: data: URIs inline, https and ipfs fetched. */
export async function readRegistrationFile(uri, { fetchImpl = globalThis.fetch, ipfsGateway = 'https://ipfs.io/ipfs/' } = {}) {
  if (!uri) throw new Error('agent has no tokenURI');
  const m = /^data:([^,;]*)(;base64)?,(.*)$/s.exec(uri);
  if (m) return JSON.parse(m[2] ? b64utf8(m[3]) : decodeURIComponent(m[3]));
  const url = uri.startsWith('ipfs://') ? ipfsGateway + uri.slice(7) : uri;
  if (!/^https:\/\//.test(url)) throw new Error(`unsupported tokenURI scheme: ${uri.slice(0, 16)}`);
  const r = await fetchImpl(url, { signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`registration file HTTP ${r.status}`);
  return r.json();
}

const identityReadAbi = parseAbi([
  'function tokenURI(uint256) view returns (string)',
  'function ownerOf(uint256) view returns (address)',
  'function getAgentWallet(uint256) view returns (address)',
]);

/**
 * Resolves an ENS agent name and checks, both ways, that it names the agent:
 *   1. agent-context declares an entry on `registry` (the ERC-8004 IdentityRegistry on `chainId`);
 *   2. ENSIP-25: agent-registration[<registry>][<agentId>] is non-empty on the name;
 *   3. ERC-8004: the agent's registration file lists this name as its ENS service;
 *   4. the name's ETH address is the agent's payee (agentWallet, else owner), so money goes where both agree.
 * `verified` is true only if all four hold. Also returns endpoints and the parsed payment preference.
 *
 * @param {object} o
 * @param {import('viem').PublicClient} o.ensClient  a client on the chain where the name lives (mainnet or sepolia)
 * @param {import('viem').PublicClient} o.registryClient  a client on the chain of the ERC-8004 registry
 */
export async function resolveAgentName({ ensClient, registryClient, name, chainId, registry, fetchImpl }) {
  const norm = normalize(name);
  chainId = BigInt(chainId ?? (await registryClient.getChainId()));
  registry = getAddress(registry);
  const checks = { declared: false, ensip25: false, registrationFile: false, payee: false };
  const problems = [];
  const text = (key) => ensClient.getEnsText({ name: norm, key }).catch(() => null);

  const [rawContext, mcp, a2a, web, addr, prefHex] = await Promise.all([
    text('agent-context'), text('agent-endpoint[mcp]'), text('agent-endpoint[a2a]'), text('agent-endpoint[web]'),
    ensClient.getEnsAddress({ name: norm }).catch(() => null),
    getEnsData(ensClient, norm, 'payment-preference'),
  ]);

  let context = null;
  let agentId = null;
  try {
    context = rawContext ? JSON.parse(rawContext) : null;
  } catch {
    problems.push('agent-context is not JSON');
  }
  const want = caip10(chainId, registry).toLowerCase();
  const entry = context?.registrations?.find((r) => String(r.agentRegistry).toLowerCase() === want);
  if (entry && /^\d+$/.test(String(entry.agentId))) {
    agentId = BigInt(entry.agentId);
    checks.declared = true;
  } else problems.push(`agent-context declares no agent on ${want}`);

  let payee = null;
  let owner = null;
  let registration = null;
  if (agentId !== null) {
    const att = await text(agentRegistrationKey(chainId, registry, agentId));
    if (att) checks.ensip25 = true;
    else problems.push('ENSIP-25 agent-registration record missing');

    try {
      const read = (functionName) => registryClient.readContract({ address: registry, abi: identityReadAbi, functionName, args: [agentId] });
      const [uri, own, wallet] = await Promise.all([read('tokenURI'), read('ownerOf'), read('getAgentWallet').catch(() => null)]);
      owner = getAddress(own);
      payee = wallet && wallet !== '0x0000000000000000000000000000000000000000' ? getAddress(wallet) : owner;
      registration = await readRegistrationFile(uri, { fetchImpl });
      const ens = (registration.services || registration.endpoints || []).filter((s) => String(s.name).toUpperCase() === 'ENS');
      if (ens.some((s) => normalize(String(s.endpoint)) === norm)) checks.registrationFile = true;
      else problems.push('the agent registration file does not claim this name');
    } catch (e) {
      problems.push(`registry read failed: ${e.shortMessage || e.message}`);
    }
    if (payee && addr && getAddress(addr) === payee) checks.payee = true;
    else problems.push(addr ? `name's address ${addr} is not the agent's payee ${payee}` : 'name has no ETH address');
  }

  let paymentPreference = [];
  try {
    paymentPreference = parseErc7930List(prefHex);
  } catch (e) {
    problems.push(`payment-preference ignored: ${e.message}`);
  }

  return {
    name: norm,
    agentId,
    registry: caip10(chainId, registry),
    owner,
    payee,
    address: addr ? getAddress(addr) : null,
    endpoints: { mcp, a2a, web },
    context,
    registration,
    paymentPreference,
    checks,
    verified: Object.values(checks).every(Boolean),
    problems,
  };
}

/** The first payment-preference entry on `chainId` that names a token (ENSIP-31: earliest entry wins). */
export function preferredToken(paymentPreference, chainId) {
  const hit = paymentPreference.find((p) => p.chainId === BigInt(chainId) && p.address && isAddress(p.address));
  return hit ? hit.address : null;
}
