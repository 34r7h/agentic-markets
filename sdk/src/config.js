import { createPublicClient, http } from 'viem';
import { mainnet, sepolia } from 'viem/chains';
import { privateKeyToAccount } from 'viem/accounts';
import { ProofPay } from './client.js';

/**
 * Builds a ProofPay client from env: PROOFPAY_NETWORK, PROOFPAY_ESCROW, PROOFPAY_RPC_URL, PROOFPAY_PRIVATE_KEY (optional),
 * PROOFPAY_ENS_RPC_URL (optional: where ENS names are read; Ethereum mainnet for celo, Sepolia otherwise).
 */
export function fromEnv(env = process.env) {
  const network = env.PROOFPAY_NETWORK || 'celo';
  const escrow = env.PROOFPAY_ESCROW;
  if (!escrow) throw new Error('set PROOFPAY_ESCROW to the deployed ProofPayEscrow address');
  const key = env.PROOFPAY_PRIVATE_KEY;
  const account = key ? privateKeyToAccount(key.startsWith('0x') ? key : `0x${key}`) : undefined;
  const ensClient = env.PROOFPAY_ENS_RPC_URL
    ? createPublicClient({ chain: network === 'celo' ? mainnet : sepolia, transport: http(env.PROOFPAY_ENS_RPC_URL) })
    : undefined;
  return new ProofPay({ network, escrow, rpcUrl: env.PROOFPAY_RPC_URL, account, ensClient });
}
