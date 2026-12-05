// The L2 red-team proofs, kept as regressions. Read-only: no key file is opened, no transaction is sent.
//   node test/review-proofs.mjs
// [1] the SDK's Released ABI decodes the live escrow's Released logs (it missed `indexed` on payee, so it decoded none);
// [2] a self-consistent lookalike that passed all five checks before the fix is refused, by the one anchor it breaks;
// [3] resolveAgentName never throws, even for a name normalize() rejects.
import {
  decodeEventLog, encodeAbiParameters, encodeEventTopics, getAddress, keccak256, parseAbi, parseEventLogs, toHex, zeroAddress,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { chain, publicClient as pub, SEPOLIA } from '../src/config.js';
import { consentTypedData, leashRecords, registrationFile, resolveAgentName } from '../src/ens.js';
import { deployments, fleetState, resolveAgent } from '../src/fleet.js';
import { escrowAbi } from '../src/leash.js';

let pass = 0;
let fail = 0;
function check(id, ok, detail) {
  if (ok) pass++;
  else fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${id}`, JSON.stringify(detail, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
}

// ------------------------------------------------------------------ [1] Released
// ProofPayEscrow.sol:92, the escrow's own declaration.
const contractAbi = parseAbi(['event Released(bytes32 indexed escrowId, uint256 indexed agentId, address indexed payee, uint256 amount, bytes32 resultHash, uint8 score)']);
{
  // Offline: a log built from the contract's signature decodes through the SDK's ABI with payee and amount intact.
  const args = { escrowId: keccak256(toHex('e')), agentId: 11705n, payee: getAddress('0x4D4f6Bea35781b34A695F99f49E5753c4c13e7df') };
  const topics = encodeEventTopics({ abi: contractAbi, eventName: 'Released', args });
  const data = encodeAbiParameters([{ type: 'uint256' }, { type: 'bytes32' }, { type: 'uint8' }], [2_000_000n, keccak256(toHex('r')), 100]);
  let ev = null;
  try { ev = decodeEventLog({ abi: escrowAbi, topics, data, strict: true }); } catch (e) { ev = { error: e.shortMessage || e.message.split('\n')[0] }; }
  check('1a Released decodes a contract-encoded log', ev.eventName === 'Released' && ev.args.payee === args.payee && ev.args.amount === 2_000_000n && ev.args.score === 100, ev.args || ev);

  // Live: every Released log the escrow emitted in the last ~4 days decodes through the SDK's ABI.
  const tip = await pub.getBlockNumber();
  const logs = await pub.getLogs({ address: SEPOLIA.escrow, fromBlock: tip - 29_000n, toBlock: tip });
  const sdk = parseEventLogs({ abi: escrowAbi, logs }).filter((e) => e.eventName === 'Released');
  const right = parseEventLogs({ abi: contractAbi, logs });
  const same = sdk.every((e, i) => e.args.payee === right[i].args.payee && e.args.amount === right[i].args.amount);
  check('1b live Released logs: the SDK decodes every one the contract ABI does', right.length > 0 && sdk.length === right.length && same, { blocks: `${tip - 29_000n}..${tip}`, sdk: sdk.length, contract: right.length });
}

// ------------------------------------------------------------------ [2] the anchors
const parent = fleetState().parent?.name;
const { policy, tokens } = deployments();
const registry = SEPOLIA.identity;
const owner = privateKeyToAccount(generatePrivateKey()); // the lookalike builder signs its own consent
const account = getAddress('0x000000000000000000000000000000000000a77a'); // stands for any contract with owner() = builder
const agentId = 424242n;
const token = tokens.USDC;
const cap = 2_000_000n;

/**
 * A reader that serves `name`'s records exactly as a builder who controls them would write them: every one of the
 * five checks is self-consistent. `tweak` changes the records or the chain reads to flip one condition.
 */
async function lookalike(name, { recordPolicy = policy, attestation = '1', onChainCap = cap } = {}) {
  const consent = await owner.signTypedData(consentTypedData({ chainId: chain.id, policy: recordPolicy, name, account, token, cap }));
  const rec = leashRecords({ chainId: chain.id, registry, agentId, name, account, policy: recordPolicy, token, cap, consent });
  const key = Object.keys(rec.texts).find((k) => k.startsWith('agent-registration['));
  rec.texts[key] = attestation;
  const uri = registrationFile({ chainId: chain.id, registry, name, agentId });
  return {
    chain,
    getEnsText: async ({ key: k }) => rec.texts[k] ?? null,
    getEnsAddress: async () => rec.address,
    readContract: async ({ address, functionName, args }) => {
      if (functionName === 'tokenURI') return uri;
      if (functionName === 'ownerOf') return account;
      if (functionName === 'getAgentWallet') return zeroAddress;
      if (functionName === 'owner') return owner.address;
      // the cap a policy enforces: only the deployed LeashPolicy knows this account
      if (functionName === 'dailyCap') return getAddress(address) === policy && args[0] === account && args[1] === token ? onChainCap : 0n;
      throw new Error('no data record');
    },
  };
}
const only = (r, key) => !r.verified && Object.entries(r.checks).every(([k, v]) => v === (k !== key));

{
  const name = `scout.${parent}`;
  const ok = await resolveAgent(name, { client: await lookalike(name) });
  check('2a control: a self-consistent name under the fleet parent, the deployed policy and its on-chain cap verifies', ok.verified, { name, checks: ok.checks, problems: ok.problems });

  const evil = 'scout.leashed-eth.eth';
  const r1 = await resolveAgent(evil, { client: await lookalike(evil) });
  check('2b a lookalike parent is refused: declared alone fails', only(r1, 'declared'), { name: evil, checks: r1.checks, problems: r1.problems });
  // resolveAgentName with no parent or policy given verifies nothing (it no longer trusts self-consistency alone).
  const bare = await resolveAgentName({ client: await lookalike(evil), name: evil, chainId: chain.id, registry });
  check('2b\' resolveAgentName with no anchors given verifies nothing', !bare.verified, { checks: bare.checks, problems: bare.problems });

  const deep = `scout.x.${parent}`;
  const r2 = await resolveAgent(deep, { client: await lookalike(deep) });
  check('2c a deeper name under the parent is refused: declared alone fails', only(r2, 'declared'), { name: deep, checks: r2.checks, problems: r2.problems });

  const r3 = await resolveAgent(name, { client: await lookalike(name, { attestation: 'yes' }) });
  check('2d an ENSIP-25 value other than "1" is refused: ensip25 alone fails', only(r3, 'ensip25'), { checks: r3.checks, problems: r3.problems });

  const r4 = await resolveAgent(name, { client: await lookalike(name, { recordPolicy: '0x000000000000000000000000000000000000dEaD' }) });
  check('2e leash.policy other than the deployed LeashPolicy is refused: consent alone fails', only(r4, 'consent'), { checks: r4.checks, problems: r4.problems });

  const r5 = await resolveAgent(name, { client: await lookalike(name, { onChainCap: 1n }) });
  check('2f leash.cap other than the on-chain dailyCap is refused: consent alone fails', only(r5, 'consent'), { checks: r5.checks, problems: r5.problems });

  const r6 = await resolveAgent(name, { client: await lookalike(name, { onChainCap: 0n }) });
  check('2g an account with no on-chain cap is refused: consent alone fails', only(r6, 'consent'), { checks: r6.checks, problems: r6.problems });
}

// ------------------------------------------------------------------ [3] never throws
{
  let threw = null;
  let r = null;
  try {
    r = await resolveAgent('sc0ut..leashed.eth', { client: await lookalike(`scout.${parent}`) });
  } catch (e) {
    threw = e.shortMessage || e.message.split('\n')[0];
  }
  check('3 a malformed name is refused, not thrown', !threw && r && !r.verified && r.problems.length > 0, { threw, verified: r?.verified, problems: r?.problems });
}

console.log(`\n${pass}/${pass + fail} pass`);
process.exitCode = fail ? 1 : 0;
