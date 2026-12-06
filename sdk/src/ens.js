// ENS names for leashed agents: name an ERC-8004 agent and its Bloxchain account with ENS, and refuse to pay a name
// unless the name, the agent and the account's owner all vouch for each other.
//
//   ENSIP-25  agent-registration[<ERC-7930 registry>][<agentId>] = "1"  (the name owner attests the agent entry)
//   ENSIP-26  agent-context (JSON listing the agent's registrations), agent-endpoint[mcp|a2a|web]
//   ENSIP-31  payment-preference (ENSIP-24 data): ERC-7930 assets in order of chain preference
//   ERC-8004  the agent's registration file lists { name: "ENS", endpoint: <name> } in its services
//   LEASH     leash.policy, leash.token, leash.cap, leash.consent (the account owner's EIP-712 signature),
//             leash.service (what the agent sells) and leash.price (its asking price per job, "<amount> <SYMBOL>")
import {
  bytesToHex, decodeFunctionResult, encodeFunctionData, getAddress, hexToBytes, isAddress, namehash, parseAbi, parseAbiItem,
  recoverTypedDataAddress, toHex, zeroAddress,
} from 'viem';
import { normalize, packetToBytes } from 'viem/ens';

// ------------------------------------------------------------------ ERC-7930 interoperable addresses

/** ERC-7930 (v1) EVM address: 0x0001 | 0x0000 (eip155) | len | chainRef | len | address. No address = the chain. */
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
    out.push({ chainId: refLen ? BigInt(bytesToHex(ref)) : null, address: addrLen ? getAddress(bytesToHex(addr)) : null });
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

// ------------------------------------------------------------------ leash.consent (EIP-712)

/**
 * The owner's consent to a leash: "this name's account is mine, it runs under this policy, and it may spend up to
 * `cap` of `token` a day without asking me." Signed by the BasicAccount's owner; payer check 5 recovers it.
 * The miniapp and the SDK both use this one definition.
 */
export function consentTypedData({ chainId, policy, name, account, token, cap }) {
  return {
    domain: { name: 'LEASH', version: '1', chainId: Number(chainId), verifyingContract: getAddress(policy) },
    types: {
      Consent: [
        { name: 'name', type: 'string' },
        { name: 'account', type: 'address' },
        { name: 'token', type: 'address' },
        { name: 'cap', type: 'uint256' },
      ],
    },
    primaryType: 'Consent',
    message: { name: normalize(name), account: getAddress(account), token: getAddress(token), cap: BigInt(cap) },
  };
}

// ------------------------------------------------------------------ writing records (ENSv2 Permissioned Resolver)

export const permissionedResolverAbi = parseAbi([
  'function setText(bytes name, string key, string value)',
  'function setAddress(bytes name, uint256 coinType, bytes addressBytes)',
  'function setData(bytes name, string key, bytes value)',
  'function multicall(bytes[] calls) returns (bytes[])',
]);

export const dnsEncode = (name) => toHex(packetToBytes(normalize(name)));

/** The ERC-8004 registration file for a leashed agent, as a data: URI. */
export function registrationFile({ chainId, registry, name, description, agentId }) {
  const file = {
    type: 'https://eips.ethereum.org/EIPS/eip-8004#registration-v1',
    name,
    description,
    services: [{ name: 'ENS', endpoint: normalize(name) }],
    supportedTrust: ['reputation'],
  };
  if (agentId !== undefined && agentId !== null) file.registrations = [{ agentId: Number(agentId), agentRegistry: caip10(chainId, registry) }];
  return `data:application/json;base64,${Buffer.from(JSON.stringify(file)).toString('base64')}`;
}

/**
 * Every record a leashed agent's name carries. Returns { texts, data, address }.
 * `account` is the agent's BasicAccount: it is the name's address, the ERC-8004 identity's owner and so its payee.
 */
export function leashRecords({
  chainId, registry, agentId, name, description, account, policy, token, cap, consent, endpoints = {}, paymentPreference = [],
  service, price,
}) {
  const context = {
    type: 'leash-agent-context-v1',
    name: normalize(name),
    description,
    registrations: [{ agentRegistry: caip10(chainId, registry), agentId: String(agentId) }],
    leash: { account: getAddress(account), policy: policy ? getAddress(policy) : null },
  };
  const texts = {
    [agentRegistrationKey(chainId, registry, agentId)]: '1',
    'agent-context': JSON.stringify(context),
  };
  for (const [proto, url] of Object.entries(endpoints)) if (url) texts[`agent-endpoint[${proto}]`] = url;
  if (description) texts.description = description;
  if (policy) texts['leash.policy'] = getAddress(policy);
  if (token) texts['leash.token'] = getAddress(token);
  if (cap !== undefined && cap !== null) texts['leash.cap'] = BigInt(cap).toString();
  if (consent) texts['leash.consent'] = consent;
  if (service) texts['leash.service'] = service;
  if (price) texts['leash.price'] = price;
  const pref = paymentPreference.map((p) => erc7930(p.chainId, p.address).slice(2)).join('');
  return { texts, data: pref ? { 'payment-preference': `0x${pref}` } : {}, address: getAddress(account) };
}

/** Encoded resolver calls (for multicall) that write `records` to `name`. */
export function recordCalls(name, { texts = {}, data = {}, address }) {
  const n = dnsEncode(name);
  const calls = [];
  if (address) calls.push(encodeFunctionData({ abi: permissionedResolverAbi, functionName: 'setAddress', args: [n, 60n, address] }));
  for (const [k, v] of Object.entries(texts)) calls.push(encodeFunctionData({ abi: permissionedResolverAbi, functionName: 'setText', args: [n, k, v] }));
  for (const [k, v] of Object.entries(data)) calls.push(encodeFunctionData({ abi: permissionedResolverAbi, functionName: 'setData', args: [n, k, v] }));
  return calls;
}

/** Resolver calls that empty every record `leashRecords` can write, plus any extra text keys given. */
export function clearCalls(name, { chainId, registry, agentId, extraTexts = [] }) {
  const n = dnsEncode(name);
  const keys = ['agent-context', 'description', 'leash.policy', 'leash.token', 'leash.cap', 'leash.consent', 'leash.service', 'leash.price',
    'agent-endpoint[mcp]', 'agent-endpoint[a2a]', 'agent-endpoint[web]', ...extraTexts];
  if (agentId !== undefined && agentId !== null) keys.push(agentRegistrationKey(chainId, registry, agentId));
  return [
    encodeFunctionData({ abi: permissionedResolverAbi, functionName: 'setAddress', args: [n, 60n, '0x'] }),
    ...keys.map((k) => encodeFunctionData({ abi: permissionedResolverAbi, functionName: 'setText', args: [n, k, ''] })),
    encodeFunctionData({ abi: permissionedResolverAbi, functionName: 'setData', args: [n, 'payment-preference', '0x'] }),
  ];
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

export const identityAbi = parseAbi([
  'function register(string agentURI) returns (uint256 agentId)',
  'function setAgentURI(uint256 agentId, string newURI)',
  'function transferFrom(address from, address to, uint256 tokenId)',
  'function tokenURI(uint256) view returns (string)',
  'function ownerOf(uint256) view returns (address)',
  'function getAgentWallet(uint256) view returns (address)',
  'event Registered(uint256 indexed agentId, string agentURI, address indexed owner)',
]);
const accountOwnerAbi = parseAbi(['function owner() view returns (address)']);
const dailyCapAbi = parseAbi(['function dailyCap(address account, address token) view returns (uint256)']);

/** `name` is exactly one label under `parent` (a deeper name or the parent itself is not a fleet agent). */
// ------------------------------------------------------------------ listing a parent's names from chain

/** The ENSv2 UserRegistry event register() emits (verified source of the UserRegistry implementation on Sepolia). */
export const labelRegisteredEvent = parseAbiItem(
  'event LabelRegistered(uint256 indexed tokenId, bytes32 indexed labelHash, string label, address owner, uint64 expiry, address indexed sender)');
const userRegistryReadAbi = parseAbi(['function getResolver(string label) view returns (address)']);

/**
 * Every name registered under `parent` in its ENSv2 registry and still live, read from chain: the registry's
 * LabelRegistered logs from `fromBlock` (the registry's deploy block), each label kept only while getResolver(label)
 * is set (prune unregisters, which clears it). No list is kept anywhere else. Returns [{ name, label, owner, block, tx }]
 * in registration order.
 */
export async function listSubnames(client, { parent, registry, fromBlock }) {
  const logs = await client.getLogs({ address: getAddress(registry), event: labelRegisteredEvent, fromBlock: BigInt(fromBlock), toBlock: 'latest' });
  const latest = new Map();
  for (const l of logs) latest.set(l.args.label, { label: l.args.label, owner: l.args.owner, block: l.blockNumber, tx: l.transactionHash });
  const all = [...latest.values()];
  const live = await Promise.all(all.map((x) => client.readContract({ address: getAddress(registry), abi: userRegistryReadAbi, functionName: 'getResolver', args: [x.label] })));
  return all.filter((_, i) => live[i] !== zeroAddress).map((x) => ({ ...x, name: `${x.label}.${parent}` }));
}

export function isDirectSubname(name, parent) {
  const n = normalize(name);
  const p = normalize(parent);
  if (!n.endsWith(`.${p}`)) return false;
  const label = n.slice(0, -(p.length + 1));
  return label.length > 0 && !label.includes('.');
}

/**
 * Resolves a leashed agent's name and runs the five payer checks (SPEC 4.2), all read fresh from chain:
 *   1. declared:         the name is a direct subname of `parent` (the fleet's parent, whose owner writes every
 *                        record) and its agent-context names an agent on `registry` (the ERC-8004 IdentityRegistry);
 *   2. ensip25:          the name owner attests that agent entry: agent-registration[<registry>][<agentId>] is "1";
 *   3. registrationFile: the agent's own ERC-8004 file lists this name as its ENS service;
 *   4. payee:            the name's address is the agent's payee (agentWallet, else the identity's owner);
 *   5. consent:          leash.policy is `policy` (the deployed LeashPolicy), leash.cap is that policy's dailyCap for
 *                        the name's account in leash.token, and leash.consent recovers to the account's owner() over
 *                        this name, account, policy, token and cap.
 * Self-consistency is not enough: anyone can build a name, an agent, an account and a consent that all vouch for each
 * other, so the parent and the policy are the anchors. With no `parent` or `policy` nothing verifies.
 * `verified` is true only if all five hold. Never throws: read `verified` and `problems`.
 */
export async function resolveAgentName(opts) {
  try {
    return await resolve(opts);
  } catch (e) {
    // A malformed name (normalize throws), a bad registry or a dead RPC: refused, never thrown at the payer.
    return {
      name: String(opts?.name ?? ''), agentId: null, registry: null, identityOwner: null, payee: null, address: null,
      leash: { account: null, policy: null, token: null, cap: null, owner: null, capOnChain: null },
      endpoints: {}, context: null, registration: null, paymentPreference: [],
      checks: { declared: false, ensip25: false, registrationFile: false, payee: false, consent: false },
      verified: false, problems: [`unresolvable: ${e.shortMessage || e.message}`],
    };
  }
}

async function resolve({ client, name, chainId, registry, parent, policy, fetchImpl }) {
  const norm = normalize(name);
  chainId = BigInt(chainId ?? (await client.getChainId()));
  registry = getAddress(registry);
  const checks = { declared: false, ensip25: false, registrationFile: false, payee: false, consent: false };
  const problems = [];
  const text = (key) => client.getEnsText({ name: norm, key }).catch(() => null);

  const [rawContext, mcp, a2a, web, addr, prefHex, policyT, tokenT, capT, consentT, service, price] = await Promise.all([
    text('agent-context'), text('agent-endpoint[mcp]'), text('agent-endpoint[a2a]'), text('agent-endpoint[web]'),
    client.getEnsAddress({ name: norm }).catch(() => null),
    getEnsData(client, norm, 'payment-preference'),
    text('leash.policy'), text('leash.token'), text('leash.cap'), text('leash.consent'),
    text('leash.service'), text('leash.price'),
  ]);

  // Only the fleet parent's owner can write records under it; a lookalike parent vouches for nothing.
  const inFleet = !!parent && isDirectSubname(norm, parent);
  if (!parent) problems.push('no fleet parent to check the name against');
  else if (!inFleet) problems.push(`${norm} is not a direct subname of ${normalize(parent)}`);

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
    checks.declared = inFleet;
  } else problems.push(`agent-context declares no agent on ${want}`);

  let payee = null;
  let identityOwner = null;
  let registration = null;
  if (agentId !== null) {
    // ENSIP-25's attestation value is "1"; any other non-empty value is not an attestation.
    const att = await text(agentRegistrationKey(chainId, registry, agentId));
    if (att === '1') checks.ensip25 = true;
    else problems.push(att ? `ENSIP-25 agent-registration record is ${JSON.stringify(att)}, not "1"` : 'ENSIP-25 agent-registration record missing');
    try {
      const read = (functionName) => client.readContract({ address: registry, abi: identityAbi, functionName, args: [agentId] });
      const [uri, own, wallet] = await Promise.all([read('tokenURI'), read('ownerOf'), read('getAgentWallet').catch(() => null)]);
      identityOwner = getAddress(own);
      payee = wallet && wallet !== zeroAddress ? getAddress(wallet) : identityOwner;
      registration = await readRegistrationFile(uri, { fetchImpl });
      const ens = (registration.services || registration.endpoints || []).filter((s) => String(s.name).toUpperCase() === 'ENS');
      if (ens.some((s) => { try { return normalize(String(s.endpoint)) === norm; } catch { return false; } })) checks.registrationFile = true;
      else problems.push('the agent registration file does not claim this name');
    } catch (e) {
      problems.push(`registry read failed: ${e.shortMessage || e.message}`);
    }
    if (payee && addr && getAddress(addr) === payee) checks.payee = true;
    else problems.push(addr ? `name's address ${addr} is not the agent's payee ${payee}` : 'name has no ETH address');
  }

  const leash = {
    account: addr ? getAddress(addr) : null,
    policy: policyT && isAddress(policyT) ? getAddress(policyT) : null,
    token: tokenT && isAddress(tokenT) ? getAddress(tokenT) : null,
    cap: capT && /^\d+$/.test(capT) ? BigInt(capT) : null,
    owner: null,
    capOnChain: null,
  };
  if (leash.account) leash.owner = await client.readContract({ address: leash.account, abi: accountOwnerAbi, functionName: 'owner' }).then(getAddress).catch(() => null);
  const wantPolicy = policy && isAddress(policy) ? getAddress(policy) : null;
  // The cap the records claim must be the cap the deployed policy enforces on this account, not a number in a text.
  if (wantPolicy && leash.account && leash.token) {
    leash.capOnChain = await client.readContract({ address: wantPolicy, abi: dailyCapAbi, functionName: 'dailyCap', args: [leash.account, leash.token] }).catch(() => null);
  }
  if (!consentT) problems.push('leash.consent missing');
  else if (!leash.policy || !leash.token || leash.cap === null) problems.push('leash.policy, leash.token or leash.cap missing');
  else if (!wantPolicy) problems.push('no LeashPolicy to check leash.policy against');
  else if (leash.policy !== wantPolicy) problems.push(`leash.policy ${leash.policy} is not the LeashPolicy ${wantPolicy}`);
  else if (leash.capOnChain === null) problems.push(`LeashPolicy.dailyCap unreadable for ${leash.account}`);
  else if (leash.cap === 0n || leash.capOnChain !== leash.cap) {
    problems.push(`leash.cap ${leash.cap} is not LeashPolicy.dailyCap(${leash.account}, ${leash.token}) = ${leash.capOnChain}`);
  } else if (!leash.owner) problems.push("the name's address is not a Bloxchain account with an owner()");
  else {
    try {
      const signer = await recoverTypedDataAddress({
        ...consentTypedData({ chainId, policy: leash.policy, name: norm, account: leash.account, token: leash.token, cap: leash.cap }),
        signature: consentT,
      });
      if (signer === leash.owner) checks.consent = true;
      else problems.push(`leash.consent was signed by ${signer}, not the account owner ${leash.owner}`);
    } catch (e) {
      problems.push(`leash.consent unreadable: ${e.shortMessage || e.message}`);
    }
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
    identityOwner,
    payee,
    address: addr ? getAddress(addr) : null,
    leash,
    endpoints: { mcp, a2a, web },
    service: service || null,
    price: price || null,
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
