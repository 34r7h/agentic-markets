// Sets one text record on a fleet name: node scripts/set-text.mjs <label> <key> <value>. Sent by demo.key.
import { FLEET_FILE, keyAccount, walletFor, send, readJson } from '../src/config.js';
import { permissionedResolverAbi, dnsEncode } from '../src/ens.js';
const [label, key, value] = process.argv.slice(2);
const fleet = readJson(FLEET_FILE);
const rc = await send(walletFor(keyAccount('demo.key')), { address: fleet.parent.resolver, abi: permissionedResolverAbi, functionName: 'setText', args: [dnsEncode(`${label}.${fleet.parent.name}`), key, value] });
console.log(label, key, rc.status, rc.transactionHash);
