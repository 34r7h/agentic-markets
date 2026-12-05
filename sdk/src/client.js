import {
  createPublicClient,
  createWalletClient,
  http,
  keccak256,
  stringToBytes,
  encodeAbiParameters,
  parseSignature,
  getAddress,
  parseEventLogs,
  maxUint256,
} from 'viem';
import { celo, celoSepolia, mainnet, sepolia } from 'viem/chains';
import { preferredToken, resolveAgentName } from './ens.js';
import { proofPayAbi } from './abi.js';

/** Contract addresses per network. ERC-8004 registries are the canonical deployments; tokens support EIP-3009. */
export const NETWORKS = {
  celo: {
    chain: celo,
    identity: '0x8004A169FB4a3325136EB29fA0ceB6D2e539a432',
    reputation: '0x8004BAa17C55a88189AE136b182e5fdA19dE9b63',
    selfAgentRegistry: '0xaC3DF9ABf80d0F5c020C06B04Cced27763355944',
    tokens: {
      USDC: { address: '0xcebA9300f2b948710d2653dD7B07f33A8B32118C', decimals: 6, eip712: { name: 'USDC', version: '2' } },
    },
  },
  'celo-sepolia': {
    chain: celoSepolia,
    identity: '0x8004A818BFB912233c491871b3d84c89A494BD9e',
    reputation: '0x8004B663056A597Dffe9eCcC1965A193B7388713',
    selfAgentRegistry: '0x043DaCac8b0771DD5b444bCC88f2f8BBDBEdd379',
    tokens: {
      USDC: { address: '0x01C5C0122039549AD1493B8220cABEdD739BC44E', decimals: 6, eip712: { name: 'USDC', version: '2' } },
    },
  },
  // Ethereum Sepolia: where ENSv2 runs, so agents can be named and verified (ENSIP-25/26/31). The ERC-8004
  // registries share their Celo Sepolia addresses. MockUSDC is ENSv2's freely mintable test token (no EIP-3009).
  sepolia: {
    chain: sepolia,
    rpcUrl: 'https://ethereum-sepolia-rpc.publicnode.com',
    identity: '0x8004A818BFB912233c491871b3d84c89A494BD9e',
    reputation: '0x8004B663056A597Dffe9eCcC1965A193B7388713',
    tokens: {
      USDC: { address: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238', decimals: 6, eip712: { name: 'USDC', version: '2' } },
      MockUSDC: { address: '0x240b0316df57887dbbe58b586508b19e633a14aa', decimals: 6 },
    },
  },
};

export const STATUS = ['None', 'Funded', 'Released', 'Refunded'];

const erc20Abi = [
  { type: 'function', name: 'allowance', stateMutability: 'view', inputs: [{ type: 'address' }, { type: 'address' }], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'approve', stateMutability: 'nonpayable', inputs: [{ type: 'address' }, { type: 'uint256' }], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] },
];

export const identityAbi = [
  { type: 'function', name: 'register', stateMutability: 'nonpayable', inputs: [{ name: 'agentURI', type: 'string' }], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'ownerOf', stateMutability: 'view', inputs: [{ type: 'uint256' }], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'getAgentWallet', stateMutability: 'view', inputs: [{ type: 'uint256' }], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'tokenURI', stateMutability: 'view', inputs: [{ type: 'uint256' }], outputs: [{ type: 'string' }] },
  { type: 'event', name: 'Transfer', inputs: [{ name: 'from', type: 'address', indexed: true }, { name: 'to', type: 'address', indexed: true }, { name: 'tokenId', type: 'uint256', indexed: true }] },
];

export const reputationAbi = [
  {
    type: 'function', name: 'getSummary', stateMutability: 'view',
    inputs: [{ name: 'agentId', type: 'uint256' }, { name: 'clientAddresses', type: 'address[]' }, { name: 'tag1', type: 'string' }, { name: 'tag2', type: 'string' }],
    outputs: [{ name: 'count', type: 'uint64' }, { name: 'summaryValue', type: 'int128' }, { name: 'summaryValueDecimals', type: 'uint8' }],
  },
];

/** The read side of Self Agent ID's registry (an ERC-721 of human-backed agents, proofs from the Self app). */
export const selfAgentAbi = [
  { type: 'function', name: 'hasHumanProof', stateMutability: 'view', inputs: [{ type: 'uint256' }], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'isProofFresh', stateMutability: 'view', inputs: [{ type: 'uint256' }], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'sameHuman', stateMutability: 'view', inputs: [{ type: 'uint256' }, { type: 'uint256' }], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'ownerOf', stateMutability: 'view', inputs: [{ type: 'uint256' }], outputs: [{ type: 'address' }] },
];

/** The escrow task id for an off-chain reference, e.g. taskIdFor('handoff:<task uuid>'). */
export function taskIdFor(ref) {
  return keccak256(stringToBytes(String(ref)));
}

/**
 * The escrow a requester's task id names: keccak256(abi.encode(requester, taskId)). Escrows are keyed by the
 * pair, so nobody else can occupy or redirect a requester's task id.
 */
export function escrowIdOf(requester, taskId) {
  return keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'bytes32' }], [getAddress(requester), taskId]));
}

/** A deterministic hash of a result: keccak256 of canonical JSON (sorted keys) or of the raw string. */
export function resultHashOf(result) {
  return keccak256(stringToBytes(typeof result === 'string' ? result : canonicalJson(result)));
}

export function canonicalJson(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
}

/**
 * ProofPay client: verify-then-pay escrow for agents on Celo.
 * @param {object} o
 * @param {'celo'|'celo-sepolia'|'sepolia'} [o.network]
 * @param {`0x${string}`} o.escrow  deployed ProofPayEscrow address
 * @param {string} [o.rpcUrl]
 * @param {import('viem').Account} [o.account]  signer for writes and signatures (optional for reads)
 * @param {object} [o.chain]  override chain (e.g. a local anvil fork)
 */
export class ProofPay {
  constructor({ network = 'celo', escrow, rpcUrl, account, chain, publicClient, walletClient, ensClient, receiptTimeoutMs = 120_000 } = {}) {
    const net = NETWORKS[network];
    if (!net) throw new Error(`unknown network ${network}`);
    if (!escrow) throw new Error('escrow address required');
    this.network = network;
    this.net = net;
    this.chain = chain || net.chain;
    this.escrow = getAddress(escrow);
    this.account = account;
    this.receiptTimeoutMs = receiptTimeoutMs;
    const transport = http(rpcUrl || (chain ? undefined : net.rpcUrl) || this.chain.rpcUrls.default.http[0]);
    this.public = publicClient || createPublicClient({ chain: this.chain, transport });
    this.wallet = walletClient || (account ? createWalletClient({ chain: this.chain, transport, account }) : undefined);
    this._ensClient = ensClient;
  }

  /**
   * The client ENS names are read through: the one given, else this chain's own client when it carries an ENS
   * Universal Resolver (Ethereum Sepolia), else Ethereum mainnet (Celo) or Ethereum Sepolia (Celo Sepolia).
   */
  get ens() {
    if (this._ensClient) return this._ensClient;
    if (this.chain.contracts?.ensUniversalResolver) return (this._ensClient = this.public);
    const l1 = this.network === 'celo' ? mainnet : sepolia;
    return (this._ensClient = createPublicClient({ chain: l1, transport: http() }));
  }

  token(symbolOrAddress = 'USDC') {
    const t = this.net.tokens[symbolOrAddress];
    if (t) return t;
    const hit = Object.values(this.net.tokens).find((x) => x.address.toLowerCase() === String(symbolOrAddress).toLowerCase());
    if (!hit) throw new Error(`unknown token ${symbolOrAddress}`);
    return hit;
  }

  /**
   * An escrow id from { escrowId } or { taskId, requester } (requester defaults to this account): every
   * settlement call names one requester's escrow.
   */
  escrowIdFor({ escrowId, taskId, requester } = {}) {
    if (escrowId) return escrowId;
    const who = requester || this.account?.address;
    if (!taskId || !who) throw new Error('give escrowId, or taskId with requester');
    return escrowIdOf(who, taskId);
  }

  _needWallet() {
    if (!this.wallet) throw new Error('this call signs: construct ProofPay with an account');
    return this.wallet;
  }

  async _write(address, abi, functionName, args) {
    const w = this._needWallet();
    const { request } = await this.public.simulateContract({ address, abi, functionName, args, account: this.account });
    const hash = await w.writeContract(request);
    const receipt = await this.public.waitForTransactionReceipt({ hash, timeout: this.receiptTimeoutMs });
    if (receipt.status !== 'success') throw new Error(`${functionName} reverted: ${hash}`);
    return receipt;
  }

  // ---------------------------------------------------------------- reads

  /** Read an escrow: getTask(escrowId) or getTask({ taskId, requester }). */
  async getTask(ref) {
    const escrowId = typeof ref === 'string' ? ref : this.escrowIdFor(ref);
    const [requester, token, amount, agentId, verifier, deadline, status] = await this.public.readContract({
      address: this.escrow, abi: proofPayAbi, functionName: 'tasks', args: [escrowId],
    });
    return { escrowId, requester, token, amount, agentId, verifier, deadline, status: STATUS[status] };
  }

  payeeOf(agentId) {
    return this.public.readContract({ address: this.escrow, abi: proofPayAbi, functionName: 'payeeOf', args: [BigInt(agentId)] });
  }

  /** Reputation the escrow has written for an agent: one entry per released, paid task. */
  async reputation(agentId) {
    const [count, value, decimals] = await this.public.readContract({
      address: this.net.reputation, abi: reputationAbi, functionName: 'getSummary',
      args: [BigInt(agentId), [this.escrow], 'proofpay', ''],
    });
    return { agentId: BigInt(agentId), count, average: Number(value) / 10 ** decimals, client: this.escrow };
  }

  // ---------------------------------------------------------------- Self Agent ID

  /**
   * Whether a Self Agent ID is backed by a human's passport proof, and whether that proof is fresh. A verifier
   * can require this of itself, and a requester of the verifier, before money moves.
   */
  async selfAgent(selfAgentId) {
    const id = BigInt(selfAgentId);
    const read = (functionName, args = [id]) => this.public.readContract({ address: this.net.selfAgentRegistry, abi: selfAgentAbi, functionName, args });
    const [hasHumanProof, isProofFresh, owner] = await Promise.all([read('hasHumanProof'), read('isProofFresh'), read('ownerOf').catch(() => null)]);
    return { selfAgentId: id, owner, hasHumanProof, isProofFresh, humanBacked: hasHumanProof && isProofFresh };
  }

  /** True when two Self Agent IDs prove the same human: e.g. a requester's and a verifier's, which should differ. */
  sameHuman(a, b) {
    return this.public.readContract({ address: this.net.selfAgentRegistry, abi: selfAgentAbi, functionName: 'sameHuman', args: [BigInt(a), BigInt(b)] });
  }

  // ---------------------------------------------------------------- identity

  /** Register an ERC-8004 agent owned by this account; returns { agentId, hash }. */
  async registerAgent(agentURI) {
    const receipt = await this._write(this.net.identity, identityAbi, 'register', [agentURI]);
    const logs = parseEventLogs({ abi: identityAbi, logs: receipt.logs, eventName: 'Transfer' })
      .filter((l) => l.address.toLowerCase() === this.net.identity.toLowerCase() && BigInt(l.args.from) === 0n);
    if (!logs.length) throw new Error('register: no mint event');
    return { agentId: logs[0].args.tokenId, hash: receipt.transactionHash };
  }

  // ---------------------------------------------------------------- funding

  /** Approve (if needed) and lock `amount` (base units) for this account's task; returns { hash, escrowId }. */
  async fund({ taskId, token = 'USDC', amount, agentId, verifier, deadline }) {
    const t = this.token(token);
    const owner = this.account.address;
    const allowance = await this.public.readContract({ address: t.address, abi: erc20Abi, functionName: 'allowance', args: [owner, this.escrow] });
    if (allowance < BigInt(amount)) await this._write(t.address, erc20Abi, 'approve', [this.escrow, BigInt(amount)]);
    const r = await this._write(this.escrow, proofPayAbi, 'fund', [taskId, t.address, BigInt(amount), BigInt(agentId), getAddress(verifier), BigInt(deadline)]);
    return { hash: r.transactionHash, escrowId: escrowIdOf(owner, taskId) };
  }

  /**
   * Resolves an ENS agent name against this network's ERC-8004 IdentityRegistry and checks that name and agent
   * vouch for each other (see resolveAgentName in ens.js). Never throws for a bad name: read `verified` and
   * `problems`.
   */
  resolveAgent(name, { fetchImpl } = {}) {
    return resolveAgentName({
      ensClient: this.ens, registryClient: this.public, name, chainId: this.chain.id, registry: this.net.identity, fetchImpl,
    });
  }

  /**
   * Funds a task for the agent an ENS name names. Refuses unless every check in resolveAgent passes, so money
   * only moves when the name and the ERC-8004 agent agree on each other and on the payee. With no token given,
   * pays in the first asset on this chain from the name's ENSIP-31 payment-preference that this network knows.
   * Returns { hash, escrowId, agent }.
   */
  async fundByName({ name, taskId, amount, verifier, deadline, token, fetchImpl }) {
    const agent = await this.resolveAgent(name, { fetchImpl });
    if (!agent.verified) throw new Error(`refusing to pay ${agent.name}: ${agent.problems.join('; ')}`);
    let t = token;
    if (!t) {
      const pref = preferredToken(agent.paymentPreference, this.chain.id);
      if (!pref) throw new Error(`${agent.name} names no payment token on chain ${this.chain.id}; pass token`);
      t = this.token(pref).address;
    }
    const r = await this.fund({ taskId, token: t, amount, agentId: agent.agentId, verifier, deadline });
    return { ...r, agent };
  }

  /** The EIP-3009 nonce binding a funding authorization to one task's worker, verifier and deadline. */
  fundingNonce({ taskId, token = 'USDC', amount, agentId, verifier, deadline }) {
    const t = this.token(token);
    return keccak256(encodeAbiParameters(
      [{ type: 'address' }, { type: 'uint256' }, { type: 'bytes32' }, { type: 'address' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'address' }, { type: 'uint64' }],
      [this.escrow, BigInt(this.chain.id), taskId, t.address, BigInt(amount), BigInt(agentId), getAddress(verifier), BigInt(deadline)],
    ));
  }

  /**
   * Requester signs (gasless) an EIP-3009 ReceiveWithAuthorization paying the escrow for this task.
   * Anyone may then submit it with fundWithAuthorization: the requester needs no CELO for gas.
   */
  async signFundingAuthorization({ taskId, token = 'USDC', amount, agentId, verifier, deadline, validAfter = 0, validBefore }) {
    const t = this.token(token);
    validBefore = BigInt(validBefore ?? Math.floor(Date.now() / 1000) + 3600);
    const nonce = this.fundingNonce({ taskId, token, amount, agentId, verifier, deadline });
    const signature = await this.account.signTypedData({
      domain: { name: t.eip712.name, version: t.eip712.version, chainId: this.chain.id, verifyingContract: t.address },
      types: {
        ReceiveWithAuthorization: [
          { name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
          { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' },
        ],
      },
      primaryType: 'ReceiveWithAuthorization',
      message: { from: this.account.address, to: this.escrow, value: BigInt(amount), validAfter: BigInt(validAfter), validBefore, nonce },
    });
    return {
      taskId, token: t.address, from: this.account.address, amount: String(amount), agentId: String(agentId),
      verifier: getAddress(verifier), deadline: String(deadline), validAfter: String(validAfter), validBefore: String(validBefore), signature,
    };
  }

  /** Submit a requester's signed funding authorization (any account pays the gas); the escrow is the signer's. */
  async fundWithAuthorization(auth) {
    const { r, s, v, yParity } = parseSignature(auth.signature);
    const r2 = await this._write(this.escrow, proofPayAbi, 'fundWithAuthorization', [
      auth.taskId, getAddress(auth.token), getAddress(auth.from), BigInt(auth.amount), BigInt(auth.agentId), getAddress(auth.verifier),
      BigInt(auth.deadline), BigInt(auth.validAfter), BigInt(auth.validBefore), Number(v ?? 27n + BigInt(yParity)), r, s,
    ]);
    return { hash: r2.transactionHash, escrowId: escrowIdOf(auth.from, auth.taskId) };
  }

  // ---------------------------------------------------------------- settlement

  _domain() {
    return { name: 'ProofPay', version: '1', chainId: this.chain.id, verifyingContract: this.escrow };
  }

  /**
   * Verifier signs Release(escrowId, resultHash, score 0-100). The signature can be relayed by anyone.
   * Name the escrow as { escrowId } or { taskId, requester }; the verifier is not the requester, so give requester.
   */
  async signRelease({ resultHash, score, ...ref }) {
    if (!(score >= 0 && score <= 100)) throw new Error('score must be 0-100');
    return this.account.signTypedData({
      domain: this._domain(),
      types: { Release: [{ name: 'escrowId', type: 'bytes32' }, { name: 'resultHash', type: 'bytes32' }, { name: 'score', type: 'uint8' }] },
      primaryType: 'Release',
      message: { escrowId: this._ref(ref), resultHash, score },
    });
  }

  /** Verifier signs Reject(escrowId, reasonHash): refunds the requester. */
  async signReject({ reasonHash, ...ref }) {
    return this.account.signTypedData({
      domain: this._domain(),
      types: { Reject: [{ name: 'escrowId', type: 'bytes32' }, { name: 'reasonHash', type: 'bytes32' }] },
      primaryType: 'Reject',
      message: { escrowId: this._ref(ref), reasonHash },
    });
  }

  // A settlement names an escrow outright or by (taskId, requester); a bare taskId would silently pick this account.
  _ref(ref) {
    if (!ref.escrowId && !ref.requester) throw new Error('give escrowId, or taskId with requester');
    return this.escrowIdFor(ref);
  }

  async release({ resultHash, score, signature, ...ref }) {
    const r = await this._write(this.escrow, proofPayAbi, 'release', [this._ref(ref), resultHash, score, signature]);
    const ev = parseEventLogs({ abi: proofPayAbi, logs: r.logs });
    const fb = ev.find((e) => e.eventName === 'FeedbackRecorded');
    return { hash: r.transactionHash, feedbackRecorded: fb ? fb.args.ok : false };
  }

  async reject({ reasonHash, signature, ...ref }) {
    const r = await this._write(this.escrow, proofPayAbi, 'reject', [this._ref(ref), reasonHash, signature]);
    return { hash: r.transactionHash };
  }

  /** refundExpired(escrowId) or refundExpired({ taskId, requester }). */
  async refundExpired(ref) {
    const escrowId = typeof ref === 'string' ? ref : this._ref(ref);
    const r = await this._write(this.escrow, proofPayAbi, 'refundExpired', [escrowId]);
    return { hash: r.transactionHash };
  }

  /** Every Released event of this escrow (for activity reporting), newest last. */
  async releases({ fromBlock = 0n, toBlock = 'latest' } = {}) {
    const logs = await this.public.getContractEvents({ address: this.escrow, abi: proofPayAbi, eventName: 'Released', fromBlock, toBlock });
    return logs.map((l) => ({ ...l.args, tx: l.transactionHash, block: l.blockNumber }));
  }
}

export { maxUint256 };
