// Lets each governed account's owner submit its own meta-transactions, so the owner console approves and cancels
// straight from the owner's wallet with no relay. Bloxchain's BROADCASTER_ROLE holds up to three wallets; this adds the
// owner beside the team broadcaster. The owner requests the change (updateBroadcasterRequest), signs its approval as a
// meta-transaction, and the existing broadcaster submits it, so the account's one-day time lock is not waited out.
// The agent's role is untouched: it still holds only pay, request and the meta-transaction gate.
//
//   node owner-broadcaster.mjs            every account in deployments/sepolia.json and the fleet file
//   node owner-broadcaster.mjs 0xAcct...  just these
import fs from 'node:fs';
import path from 'node:path';
import { getAddress, parseAbi, decodeEventLog } from 'viem';
import { SecureOwnable, MetaTransactionSigner, TxAction, SECURITY_FUNCTION_SELECTORS as SOS } from '@bloxchain/sdk';
import { keyFile } from './keys.mjs';
import { chain, publicClient, DEPLOY, HERE, accountFromKeyFile, walletFor, until } from './common.mjs';

const ZERO = '0x0000000000000000000000000000000000000000';
const owner = accountFromKeyFile(keyFile('owner'));
const broadcaster = accountFromKeyFile(keyFile('broadcaster'));
const read = parseAbi(['function owner() view returns (address)', 'function getBroadcasters() view returns (address[])']);

function accounts() {
  if (process.argv.length > 2) return process.argv.slice(2).map((x) => getAddress(x));
  const out = new Set(Object.values(DEPLOY.leashAccounts || {}).map((a) => a?.account).filter(Boolean).map((x) => getAddress(x)));
  const fleetFile = process.env.LEASH_FLEET_FILE || path.join(HERE, '..', 'deployments', 'sepolia-fleet.json');
  for (const a of Object.values(JSON.parse(fs.readFileSync(fleetFile, 'utf8')).agents || {})) if (a?.account) out.add(getAddress(a.account));
  return [...out];
}

for (const account of accounts()) {
  const own = getAddress(await publicClient.readContract({ address: account, abi: read, functionName: 'owner' }));
  if (own !== owner.address) { console.log(account, 'owner is', own, 'not this owner key; skipped'); continue; }
  const before = (await publicClient.readContract({ address: account, abi: read, functionName: 'getBroadcasters' })).map((x) => getAddress(x));
  if (before.includes(owner.address)) { console.log(account, 'owner already a broadcaster', before.join(' ')); continue; }

  const asOwner = new SecureOwnable(publicClient, walletFor(owner), account, chain);
  let txId = (await asOwner.getPendingTransactions(owner.address)).at(-1);
  if (txId === undefined) {
    const r = await asOwner.updateBroadcasterRequest(owner.address, ZERO, { from: owner.address });
    const receipt = await publicClient.waitForTransactionReceipt({ hash: r.hash });
    if (receipt.status !== 'success') throw new Error(`request reverted ${r.hash}`);
    console.log(account, 'requested', r.hash);
    txId = await until(async () => (await asOwner.getPendingTransactions(owner.address)).at(-1), 'pending broadcaster request');
  }
  const params = await asOwner.createMetaTxParams(
    account, SOS.UPDATE_BROADCASTER_APPROVE_META_SELECTOR, TxAction.SIGN_META_APPROVE, 3600n, 0n, owner.address,
  );
  const unsigned = await asOwner.generateUnsignedMetaTransactionForExisting(txId, params);
  const signed = await new MetaTransactionSigner(publicClient, walletFor(owner), account, chain).signMetaTransactionWithWallet(unsigned);
  const asBroadcaster = new SecureOwnable(publicClient, walletFor(broadcaster), account, chain);
  const a = await asBroadcaster.updateBroadcasterApprovalWithMetaTx(signed, { from: broadcaster.address });
  const receipt = await publicClient.waitForTransactionReceipt({ hash: a.hash });
  if (receipt.status !== 'success') throw new Error(`approval reverted ${a.hash}`);
  const after = await until(async () => {
    const b = (await publicClient.readContract({ address: account, abi: read, functionName: 'getBroadcasters', blockNumber: receipt.blockNumber })).map((x) => getAddress(x));
    return b.includes(owner.address) ? b : undefined;
  }, `${account}: owner in the broadcaster role after ${a.hash}`);
  console.log(account, 'approved', a.hash, 'broadcasters', after.join(' '));
}
