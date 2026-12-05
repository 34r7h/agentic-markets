// Names two ERC-8004 agents with ENS on Ethereum Sepolia, the way any ProofPay worker would be named:
//   1. each agent registers itself in the ERC-8004 IdentityRegistry with a registration file whose services list
//      { name: "ENS", endpoint: "<label>.<parent>" }, then rewrites it with its agentId in `registrations`;
//   2. the parent name's owner writes each subname's records on its ENSv2 Permissioned Resolver (wildcard):
//      ETH address = the agent's wallet, ENSIP-25 attestation, ENSIP-26 agent-context/endpoints, ENSIP-31 payment-preference;
//   3. reads each name back through ProofPay.resolveAgent and requires verified.
// Idempotent: state lives in ~/.config/proofpay-ethglobal/ens-state.json. Every transaction here is among the
// maintainers' own keys: a self-test, labelled as such, never counted as activity.
//
//   node scripts/ens-setup.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPublicClient, createWalletClient, http } from 'viem';
import { sepolia } from 'viem/chains';
import { privateKeyToAccount } from 'viem/accounts';
import { ProofPay, NETWORKS, identityAbi, agentRecords, recordCalls, permissionedResolverAbi, caip10 } from '../src/index.js';

const DIR = path.join(os.homedir(), '.config/proofpay-ethglobal');
const STATE = path.join(DIR, 'ens-state.json');
const state = JSON.parse(fs.readFileSync(STATE, 'utf8'));
const save = () => fs.writeFileSync(STATE, JSON.stringify(state, null, 2), { mode: 0o600 });
const key = (f) => privateKeyToAccount(fs.readFileSync(path.join(DIR, f), 'utf8').trim());

const RPC = process.env.SEPOLIA_RPC || NETWORKS.sepolia.rpcUrl;
const pub = createPublicClient({ chain: sepolia, transport: http(RPC) });
const net = NETWORKS.sepolia;
const MOCK_USDC = net.tokens.MockUSDC.address;

const AGENTS = [
  {
    label: 'scout', keyFile: 'agent-scout.key',
    description: 'ProofPay demo agent (self-test): research and sourcing tasks, paid on verified results.',
  },
  {
    label: 'forge', keyFile: 'agent-forge.key',
    description: 'ProofPay demo agent (self-test): build tasks, paid on verified results.',
  },
];

const setUriAbi = [{ type: 'function', name: 'setAgentURI', stateMutability: 'nonpayable', inputs: [{ type: 'uint256' }, { type: 'string' }], outputs: [] }];

function registrationFile({ name, description, agentId }) {
  const file = {
    type: 'https://eips.ethereum.org/EIPS/eip-8004#registration-v1',
    name,
    description,
    services: [{ name: 'ENS', endpoint: name }],
    x402Support: false,
    active: true,
    supportedTrust: ['reputation'],
  };
  if (agentId !== undefined) file.registrations = [{ agentId: Number(agentId), agentRegistry: caip10(sepolia.id, net.identity) }];
  return `data:application/json;base64,${Buffer.from(JSON.stringify(file)).toString('base64')}`;
}

state.agents ||= {};
const owner = key('demo.key');
const ownerWallet = createWalletClient({ chain: sepolia, transport: http(RPC), account: owner });

for (const a of AGENTS) {
  const name = `${a.label}.${state.name}`;
  const account = key(a.keyFile);
  const pp = new ProofPay({ network: 'sepolia', escrow: state.escrow, rpcUrl: RPC, account });
  const s = (state.agents[a.label] ||= { name, wallet: account.address });

  // 1. ERC-8004 identity, then the registration file with its own agentId.
  if (!s.agentId) {
    const r = await pp.registerAgent(registrationFile({ name, description: a.description }));
    s.agentId = String(r.agentId);
    s.register_tx = r.hash;
    save();
    console.log(a.label, 'registered agentId', s.agentId, r.hash);
  }
  const want = registrationFile({ name, description: a.description, agentId: s.agentId });
  const have = await pub.readContract({ address: net.identity, abi: identityAbi, functionName: 'tokenURI', args: [BigInt(s.agentId)] });
  if (have !== want) {
    const r = await pp._write(net.identity, setUriAbi, 'setAgentURI', [BigInt(s.agentId), want]);
    s.uri_tx = r.transactionHash;
    save();
    console.log(a.label, 'setAgentURI', r.transactionHash);
  }

  // 2. ENS records on the parent's resolver, written by the parent name's owner.
  const records = agentRecords({
    chainId: sepolia.id,
    registry: net.identity,
    agentId: s.agentId,
    name,
    description: a.description,
    payee: account.address,
    paymentPreference: [{ chainId: sepolia.id, address: MOCK_USDC }],
  });
  const check = await pp.resolveAgent(name);
  if (!check.verified || check.address !== account.address) {
    const hash = await ownerWallet.writeContract({
      address: state.resolver, abi: permissionedResolverAbi, functionName: 'multicall', args: [recordCalls(name, records)],
    });
    const rc = await pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
    if (rc.status !== 'success') throw new Error(`records multicall reverted ${hash}`);
    s.records_tx = hash;
    save();
    console.log(a.label, 'records', hash);
  }

  // 3. Read back: the name must now verify end to end.
  const got = await pp.resolveAgent(name);
  console.log(name, JSON.stringify({ agentId: String(got.agentId), verified: got.verified, checks: got.checks, payee: got.payee, pref: got.paymentPreference.map((p) => `${p.chainId}:${p.address}`), problems: got.problems }));
  if (!got.verified) process.exitCode = 1;
}
