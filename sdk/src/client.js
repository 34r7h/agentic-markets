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
import { celo, celoSepolia } from 'viem/chains';
import { proofPayAbi } from './abi.js';

/** Contract addresses per network. ERC-8004 registries are the canonical deployments; tokens support EIP-3009. */
export const NETWORKS = {
  celo: {
    chain: celo,
    identity: '0x8004A169FB4a3325136EB29fA0ceB6D2e539a432',
    reputation: '0x8004BAa17C55a88189AE136b182e5fdA19dE9b63',
    tokens: {
      USDC: { address: '0xcebA9300f2b948710d2653dD7B07f33A8B32118C', decimals: 6, eip712: { name: 'USDC', version: '2' } },
    },
  },
  'celo-sepolia': {
    chain: celoSepolia,
    identity: '0x8004A818BFB912233c491871b3d84c89A494BD9e',
    reputation: '0x8004B663056A597Dffe9eCcC1965A193B7388713',
    tokens: {
      USDC: { address: '0x01C5C0122039549AD1493B8220cABEdD739BC44E', decimals: 6, eip712: { name: 'USDC', version: '2' } },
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

/** The escrow task id for an off-chain reference, e.g. taskIdFor('handoff:<task uuid>'). */
export function taskIdFor(ref) {
  return keccak256(stringToBytes(String(ref)));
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
 * @param {'celo'|'celo-sepolia'} [o.network]
 * @param {`0x${string}`} o.escrow  deployed ProofPayEscrow address
 * @param {string} [o.rpcUrl]
 * @param {import('viem').Account} [o.account]  signer for writes and signatures (optional for reads)
 * @param {object} [o.chain]  override chain (e.g. a local anvil fork)
 */
export class ProofPay {
  constructor({ network = 'celo', escrow, rpcUrl, account, chain, publicClient, walletClient, receiptTimeoutMs = 120_000 } = {}) {
    const net = NETWORKS[network];
    if (!net) throw new Error(`unknown network ${network}`);
    if (!escrow) throw new Error('escrow address required');
    this.network = network;
    this.net = net;
    this.chain = chain || net.chain;
    this.escrow = getAddress(escrow);
    this.account = account;
    this.receiptTimeoutMs = receiptTimeoutMs;
    const transport = http(rpcUrl || this.chain.rpcUrls.default.http[0]);
    this.public = publicClient || createPublicClient({ chain: this.chain, transport });
    this.wallet = walletClient || (account ? createWalletClient({ chain: this.chain, transport, account }) : undefined);
  }

  token(symbolOrAddress = 'USDC') {
    const t = this.net.tokens[symbolOrAddress];
    if (t) return t;
    const hit = Object.values(this.net.tokens).find((x) => x.address.toLowerCase() === String(symbolOrAddress).toLowerCase());
    if (!hit) throw new Error(`unknown token ${symbolOrAddress}`);
    return hit;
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

  async getTask(taskId) {
    const [requester, token, amount, agentId, verifier, deadline, status] = await this.public.readContract({
      address: this.escrow, abi: proofPayAbi, functionName: 'tasks', args: [taskId],
    });
    return { taskId, requester, token, amount, agentId, verifier, deadline, status: STATUS[status] };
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

  /** Approve (if needed) and lock `amount` (base units) for a task. */
  async fund({ taskId, token = 'USDC', amount, agentId, verifier, deadline }) {
    const t = this.token(token);
    const owner = this.account.address;
    const allowance = await this.public.readContract({ address: t.address, abi: erc20Abi, functionName: 'allowance', args: [owner, this.escrow] });
    if (allowance < BigInt(amount)) await this._write(t.address, erc20Abi, 'approve', [this.escrow, BigInt(amount)]);
    const r = await this._write(this.escrow, proofPayAbi, 'fund', [taskId, t.address, BigInt(amount), BigInt(agentId), getAddress(verifier), BigInt(deadline)]);
    return { hash: r.transactionHash };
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

  /** Submit a requester's signed funding authorization (any account pays the gas). */
  async fundWithAuthorization(auth) {
    const { r, s, v, yParity } = parseSignature(auth.signature);
    const r2 = await this._write(this.escrow, proofPayAbi, 'fundWithAuthorization', [
      auth.taskId, getAddress(auth.token), getAddress(auth.from), BigInt(auth.amount), BigInt(auth.agentId), getAddress(auth.verifier),
      BigInt(auth.deadline), BigInt(auth.validAfter), BigInt(auth.validBefore), Number(v ?? 27n + BigInt(yParity)), r, s,
    ]);
    return { hash: r2.transactionHash };
  }

  // ---------------------------------------------------------------- settlement

  _domain() {
    return { name: 'ProofPay', version: '1', chainId: this.chain.id, verifyingContract: this.escrow };
  }

  /** Verifier signs Release(taskId, resultHash, score 0-100). The signature can be relayed by anyone. */
  signRelease({ taskId, resultHash, score }) {
    if (!(score >= 0 && score <= 100)) throw new Error('score must be 0-100');
    return this.account.signTypedData({
      domain: this._domain(),
      types: { Release: [{ name: 'taskId', type: 'bytes32' }, { name: 'resultHash', type: 'bytes32' }, { name: 'score', type: 'uint8' }] },
      primaryType: 'Release',
      message: { taskId, resultHash, score },
    });
  }

  /** Verifier signs Reject(taskId, reasonHash): refunds the requester. */
  signReject({ taskId, reasonHash }) {
    return this.account.signTypedData({
      domain: this._domain(),
      types: { Reject: [{ name: 'taskId', type: 'bytes32' }, { name: 'reasonHash', type: 'bytes32' }] },
      primaryType: 'Reject',
      message: { taskId, reasonHash },
    });
  }

  async release({ taskId, resultHash, score, signature }) {
    const r = await this._write(this.escrow, proofPayAbi, 'release', [taskId, resultHash, score, signature]);
    const ev = parseEventLogs({ abi: proofPayAbi, logs: r.logs });
    const fb = ev.find((e) => e.eventName === 'FeedbackRecorded');
    return { hash: r.transactionHash, feedbackRecorded: fb ? fb.args.ok : false };
  }

  async reject({ taskId, reasonHash, signature }) {
    const r = await this._write(this.escrow, proofPayAbi, 'reject', [taskId, reasonHash, signature]);
    return { hash: r.transactionHash };
  }

  async refundExpired(taskId) {
    const r = await this._write(this.escrow, proofPayAbi, 'refundExpired', [taskId]);
    return { hash: r.transactionHash };
  }

  /** Every Released event of this escrow (for activity reporting), newest last. */
  async releases({ fromBlock = 0n, toBlock = 'latest' } = {}) {
    const logs = await this.public.getContractEvents({ address: this.escrow, abi: proofPayAbi, eventName: 'Released', fromBlock, toBlock });
    return logs.map((l) => ({ ...l.args, tx: l.transactionHash, block: l.blockNumber }));
  }
}

export { maxUint256 };
