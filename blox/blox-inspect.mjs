// Reads the governed account's guard and roles back from chain: every registered function with its whitelist, every
// role with its wallets and permissions. Usage: node blox-inspect.mjs [account | state key]   (default: buyer)
import { getAddress, isAddress } from 'viem';
import { GuardController, EngineBlox } from '@bloxchain/sdk';
import { keyFile } from './keys.mjs';
import { chain, publicClient, accountFromKeyFile, readState, bigintJson, FN } from './common.mjs';

const owner = accountFromKeyFile(keyFile('owner'));
// The state file keeps one entry per state key under `accounts` (leash-account.mjs remember()).
const arg = process.argv[2] || 'buyer';
const rec = readState().accounts?.[arg];
if (!isAddress(arg) && !rec?.account) throw new Error(`${arg} is neither an address nor a state key with an account`);
const account = getAddress(isAddress(arg) ? arg : rec.account);
const g = new GuardController(publicClient, undefined, account, chain, owner.address);
const names = Object.fromEntries(Object.entries(FN).map(([k, f]) => [f.selector.toLowerCase(), k]));
const fns = [];
for (const s of await g.getSupportedFunctions(owner.address)) {
  const sel = s.slice(0, 10).toLowerCase();
  let targets = [];
  try { targets = await g.getFunctionWhitelistTargets(sel, owner.address); } catch {}
  fns.push({ sel, name: names[sel] || '', targets });
}
const roles = [];
for (const r of await g.getSupportedRoles(owner.address)) {
  let wallets = [], perms = [];
  try { wallets = await g.getAuthorizedWallets(r, owner.address); } catch {}
  try { perms = (await g.getActiveRolePermissions(r, owner.address)).map((p) => `${p.functionSelector}${names[p.functionSelector.toLowerCase()] ? '(' + names[p.functionSelector.toLowerCase()] + ')' : ''}:${p.grantedActionsBitmap}`); } catch {}
  const tag = r === EngineBlox.OWNER_ROLE ? 'OWNER' : r === EngineBlox.BROADCASTER_ROLE ? 'BROADCASTER' : r === EngineBlox.RECOVERY_ROLE ? 'RECOVERY' : '';
  roles.push({ role: r, tag, wallets, perms });
}
console.log(JSON.stringify({ account, functions: fns, roles }, bigintJson, 1));
