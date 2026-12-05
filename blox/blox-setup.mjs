// CLI over leash-account.mjs: node blox-setup.mjs [stateKey=demo] [capWeth=0.0002] [fundWeth=0.002] [adoptAccount]
// Mints (or reuses) the stateKey's governed account for the blox-agent key, wires it to LeashPolicy, sets the WETH
// cap, funds it with WETH, then reads the guard and roles back and asserts the split.
import { getAddress, parseEther, formatEther, erc20Abi } from 'viem';
import { GuardController, EngineBlox, GUARD_CONTROLLER_FUNCTION_SELECTORS as GCS } from '@bloxchain/sdk';
import { keyFile } from './keys.mjs';
import { setupLeashAccount, fundAccount } from './leash-account.mjs';
import { chain, publicClient, POLICY, policyAbi, WETH, FN, accountFromKeyFile, readState, writeState, bigintJson } from './common.mjs';

const [stateKey = 'demo', capWeth = '0.0002', fundWeth = '0.002', adopt] = process.argv.slice(2);
const agent = accountFromKeyFile(keyFile('agent')).address;
const owner = accountFromKeyFile(keyFile('owner')).address;
const { account, agentRole, txs } = await setupLeashAccount({ agent, cap: parseEther(capWeth), token: WETH, stateKey, account: adopt });

const bal = () => publicClient.readContract({ address: WETH, abi: erc20Abi, functionName: 'balanceOf', args: [account] });
if (parseEther(fundWeth) > 0n && (await bal()) < parseEther(fundWeth) / 2n) {
  const f = await fundAccount(account, parseEther(fundWeth) - (await bal()));
  txs.fund = f;
  const s = readState(); s.accounts[stateKey].fundTx = f; writeState({ accounts: s.accounts });
}

const R = new GuardController(publicClient, undefined, account, chain, owner);
const lc = (x) => x.toLowerCase();
const permsOf = async (role) => (await R.getActiveRolePermissions(role, owner)).map((p) => lc(p.functionSelector));
const targetsOf = async (sel) => (await R.getFunctionWhitelistTargets(sel, owner)).map(getAddress);
const report = {
  stateKey, account, policy: POLICY, token: WETH, agent, agentRole, txs,
  agentRoleWallets: await R.getAuthorizedWallets(agentRole, owner),
  agentRoleSelectors: await permsOf(agentRole),
  ownerHas: Object.fromEntries(['setDailyCap', 'approveRequest', 'cancel', 'erc20Approve', 'setVerifier'].map((k) => [k, false])),
  whitelist: Object.fromEntries(await Promise.all(Object.entries(FN).map(async ([k, f]) => [k, await targetsOf(f.selector)]))),
  dailyCapWeth: formatEther(await publicClient.readContract({ address: POLICY, abi: policyAbi, functionName: 'dailyCap', args: [account, WETH] })),
  accountWeth: formatEther(await bal()),
};
const ownerPerms = new Set(await permsOf(EngineBlox.OWNER_ROLE));
for (const k of Object.keys(report.ownerHas)) report.ownerHas[k] = ownerPerms.has(lc(FN[k].selector));
const expectAgent = [FN.pay.selector, FN.request.selector, GCS.REQUEST_AND_APPROVE_EXECUTION_SELECTOR].map(lc).sort();
if (JSON.stringify([...report.agentRoleSelectors].sort()) !== JSON.stringify(expectAgent)) throw new Error(`agent role is not exactly pay + request + gate: ${report.agentRoleSelectors}`);
if (!Object.values(report.ownerHas).every(Boolean)) throw new Error(`owner role lacks a grant: ${JSON.stringify(report.ownerHas)}`);
for (const [k, t] of Object.entries(report.whitelist)) {
  const want = k === 'erc20Approve' ? [WETH] : [POLICY];
  if (JSON.stringify(t) !== JSON.stringify(want)) throw new Error(`${k} allowlist ${t} != ${want}`);
}
const s = readState(); s.accounts[stateKey].verified = report; writeState({ accounts: s.accounts });
console.log(JSON.stringify(report, bigintJson, 2));
