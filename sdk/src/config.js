import { privateKeyToAccount } from 'viem/accounts';
import { ProofPay } from './client.js';

/** Builds a ProofPay client from env: PROOFPAY_NETWORK, PROOFPAY_ESCROW, PROOFPAY_RPC_URL, PROOFPAY_PRIVATE_KEY (optional). */
export function fromEnv(env = process.env) {
  const network = env.PROOFPAY_NETWORK || 'celo';
  const escrow = env.PROOFPAY_ESCROW;
  if (!escrow) throw new Error('set PROOFPAY_ESCROW to the deployed ProofPayEscrow address');
  const key = env.PROOFPAY_PRIVATE_KEY;
  const account = key ? privateKeyToAccount(key.startsWith('0x') ? key : `0x${key}`) : undefined;
  return new ProofPay({ network, escrow, rpcUrl: env.PROOFPAY_RPC_URL, account });
}
