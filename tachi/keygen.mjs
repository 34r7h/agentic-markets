// Create the owner and agent keys for Tachi Bitcoin Signet, once each, mode 600. Prints addresses only.
//   owner: ~/.config/proofpay-ethglobal/tachi-signet.key        BIP-39 mnemonic, key at m/84'/1'/0'/0/0
//   agent: ~/.config/proofpay-ethglobal/tachi-signet-agent.key  raw 32-byte secp256k1 key (hex)
// An existing file is never overwritten: it is read only to print its addresses.
import { existsSync } from "node:fs";
import { OWNER_KEY, AGENT_KEY, writeSecretOnce, newMnemonic, newRawKey, loadOwner, loadAgent, client } from "./lib.mjs";

const made = [];
if (!existsSync(OWNER_KEY)) {
  writeSecretOnce(OWNER_KEY, newMnemonic() + "\n");
  made.push("owner");
}
if (!existsSync(AGENT_KEY)) {
  writeSecretOnce(AGENT_KEY, newRawKey() + "\n");
  made.push("agent");
}

const owner = loadOwner();
const agent = loadAgent();

// The daemon must decode each Tachi address back to the same x-only key the scripts sign with.
const check = {};
for (const k of [owner, agent]) {
  const a = await client.getAddress(k.tachiAddress).catch((e) => ({ error: e.message }));
  check[k.role] = a.pubkey === k.xonly ? "ok" : `MISMATCH (${a.pubkey || a.error})`;
}

console.log(made.length ? `created: ${made.join(", ")} (mode 600)` : "keys already exist: nothing written");
console.log(`
OWNER  (${OWNER_KEY})
  Tachi address (VTXO owner, faucet target): ${owner.tachiAddress}   [daemon decodes it to this key: ${check.owner}]
  x-only public key:                         ${owner.xonly}
  EVM address (msg.sender):                  ${owner.evm}
  L1 signet P2WPKH (${owner.path}):    ${owner.l1Address}   (only for the Taurus vault deposit path)

AGENT  (${AGENT_KEY})
  Tachi address:                             ${agent.tachiAddress}   [daemon decodes it to this key: ${check.agent}]
  x-only public key:                         ${agent.xonly}
  EVM address (msg.sender):                  ${agent.evm}
  The agent needs no faucet: deploy.mjs pays it a gas float from the owner's VTXOs.`);
