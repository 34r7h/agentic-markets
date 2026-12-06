// Points each live agent's ENSIP-26 agent-endpoint[web] text record at DIRECTORY_URL?name=<name> (one setText per
// name, sent by demo.key, which holds the resolver's roles), and records the tx in the fleet file.
import { DIRECTORY_URL, FLEET_FILE, keyAccount, walletFor, send, writeJson, readJson, publicClient as pub } from '../src/config.js';
import { permissionedResolverAbi, dnsEncode } from '../src/ens.js';
import { resolveAgent } from '../src/fleet.js';
const fleet = readJson(FLEET_FILE);
const w = walletFor(keyAccount('demo.key'));
for (const [label, a] of Object.entries(fleet.agents)) {
  if (a.prunedAt) continue;
  const want = `${DIRECTORY_URL}?name=${encodeURIComponent(a.name)}`;
  const now = (await resolveAgent(a.name)).endpoints?.web;
  if (now === want) { console.log(label, 'already', want); continue; }
  const rc = await send(w, { address: fleet.parent.resolver, abi: permissionedResolverAbi, functionName: 'setText', args: [dnsEncode(a.name), 'agent-endpoint[web]', want] });
  a.endpoints = { ...(a.endpoints || {}), web: want }; a.webTx = rc.transactionHash; writeJson(FLEET_FILE, fleet);
  console.log(label, rc.status, rc.transactionHash);
}
