// Strips the roles an agent key holds on its own fleet name. Names spawned before fleet.js granted nothing
// (AGENT_NAME_ROLES = 0) gave the agent key SET_SUBREGISTRY and SET_RESOLVER (with admin) and CAN_TRANSFER's admin, so a
// leaked agent key could repoint or move its name. The agent key needs no role on the name after the mint: the parent's
// owner writes the records and unregisters on prune from its root roles.
//
//   node scripts/lock-names.mjs            dry run (default): reads the chain, prints what it would revoke, simulates
//                                          each revoke from the parent owner's address, sends nothing, loads no key
//   node scripts/lock-names.mjs --send     sends the revokes from demo.key (the parent's owner) and reads back
// Idempotent: every run reads the roles first, so a name already locked is skipped.
import { parseArgs } from 'node:util';
import { getAddress, labelhash, parseAbi, zeroAddress } from 'viem';
import { keyAccount, publicClient as pub, send, walletFor } from '../src/config.js';
import { AGENT_NAME_ROLES, fleetState } from '../src/fleet.js';

const { values: o } = parseArgs({ options: { send: { type: 'boolean', default: false } } });
const registryAbi = parseAbi([
  'function roles(uint256 anyId, address account) view returns (uint256)',
  'function findOwner(string label) view returns (address)',
  'function getResolver(string label) view returns (address)',
  'function revokeRoles(uint256 anyId, uint256 roleBitmap, address account)',
]);
// RegistryRolesLib (see ens-parent.mjs): each role is one nybble, its admin the same nybble << 128.
const ROLE_NAMES = {
  0: 'REGISTRAR', 4: 'REGISTER_RESERVED', 8: 'SET_PARENT', 12: 'UNREGISTER', 16: 'RENEW', 20: 'SET_SUBREGISTRY',
  24: 'SET_RESOLVER', 28: 'CAN_TRANSFER', 36: 'SET_URI', 120: 'CAN_NAME', 124: 'UPGRADE',
};
function roleNames(bitmap) {
  const out = [];
  for (let n = 0; n < 256; n += 4) {
    if (!((bitmap >> BigInt(n)) & 0xfn)) continue;
    const base = n % 128;
    out.push(`${ROLE_NAMES[base] || `role${base}`}${n >= 128 ? '_ADMIN' : ''}`);
  }
  return out;
}

const fleet = fleetState();
const parent = fleet.parent;
if (!parent?.registry || !parent?.owner) throw new Error('no parent registry or owner in the fleet file');
const registry = getAddress(parent.registry);
const owner = getAddress(parent.owner);
const big = (_k, v) => (typeof v === 'bigint' ? `0x${v.toString(16)}` : v);
console.log(`[lock-names] ${o.send ? 'SEND' : 'dry run'}: registry ${registry} (${parent.name}), revokes from the parent owner ${owner}`);

let planned = 0;
for (const [label, a] of Object.entries(fleet.agents || {})) {
  const name = `${label}.${parent.name}`;
  if (!a.agentKey) { console.log(name, 'skip: no agent key in the fleet file'); continue; }
  if ((await pub.readContract({ address: registry, abi: registryAbi, functionName: 'getResolver', args: [label] })) === zeroAddress) {
    console.log(name, 'skip: not registered');
    continue;
  }
  const anyId = BigInt(labelhash(label)); // any id of the name resolves to its current token (it regenerates on role changes)
  const holder = getAddress(await pub.readContract({ address: registry, abi: registryAbi, functionName: 'findOwner', args: [label] }));
  // The token holder and the agent key: on every spawned name they are the same address; check both if they differ.
  for (const who of [...new Set([getAddress(a.agentKey), holder])]) {
    const held = await pub.readContract({ address: registry, abi: registryAbi, functionName: 'roles', args: [anyId, who] });
    const excess = held & ~AGENT_NAME_ROLES;
    const row = { name, account: who, tokenHolder: who === holder, held, heldRoles: roleNames(held) };
    if (!excess) { console.log(JSON.stringify({ ...row, action: 'none: already locked' }, big)); continue; }
    planned++;
    const call = { address: registry, abi: registryAbi, functionName: 'revokeRoles', args: [anyId, excess, who] };
    let sim;
    try {
      await pub.simulateContract({ ...call, account: owner });
      sim = 'ok';
    } catch (e) {
      sim = `reverts: ${(e.shortMessage || e.message).split('\n')[0]}`;
    }
    const plan = { ...row, action: `revokeRoles(${anyId}, ${roleNames(excess).join('|')}, ${who})`, excess, simulatedFromOwner: sim };
    if (!o.send) { console.log(JSON.stringify(plan, big)); continue; }
    if (sim !== 'ok') { console.log(JSON.stringify({ ...plan, sent: false }, big)); process.exitCode = 1; continue; }
    const rc = await send(walletFor(keyAccount('demo.key')), call);
    const after = await pub.readContract({ address: registry, abi: registryAbi, functionName: 'roles', args: [anyId, who] });
    console.log(JSON.stringify({ ...plan, tx: rc.transactionHash, heldAfter: after, heldRolesAfter: roleNames(after) }, big));
    if (after & ~AGENT_NAME_ROLES) process.exitCode = 1;
  }
}
console.log(`[lock-names] ${planned} revoke(s) ${o.send ? 'processed' : 'planned; rerun with --send to send them'}`);
