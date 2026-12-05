// The decision log: one HCS topic, one JSON message per decision (allowed, refused, pending, approved, declined,
// cancelled), read back from the mirror node. The topic's submit key is a 1-of-2 KeyList of the owner and the agent,
// so only this account's two keys can write to it.
import { Client, KeyList, PrivateKey, TopicCreateTransaction, TopicMessageSubmitTransaction, AccountId, Hbar } from '@hashgraph/sdk';
import { MIRROR, readKey, accountIdOf, evmAccount, sleep } from './config.js';

const clients = {};
export async function hederaClient(role) {
  if (clients[role]) return clients[role];
  const key = PrivateKey.fromStringECDSA(readKey(role).slice(2));
  const id = await accountIdOf(evmAccount(role).address);
  if (!id) throw new Error(`the ${role} key has no Hedera account yet (fund ${evmAccount(role).address})`);
  const c = Client.forTestnet().setOperator(AccountId.fromString(id), key);
  c.setDefaultMaxTransactionFee(new Hbar(5));
  clients[role] = { client: c, key, id };
  return clients[role];
}

export async function createTopic(memo) {
  const owner = await hederaClient('operator');
  const agentPub = PrivateKey.fromStringECDSA(readKey('agent').slice(2)).publicKey;
  const submitKey = new KeyList([owner.key.publicKey, agentPub], 1);
  const tx = await new TopicCreateTransaction().setTopicMemo(memo).setAdminKey(owner.key.publicKey).setSubmitKey(submitKey)
    .freezeWith(owner.client).sign(owner.key);
  const resp = await tx.execute(owner.client);
  const receipt = await resp.getReceipt(owner.client);
  return { topicId: receipt.topicId.toString(), txId: resp.transactionId.toString() };
}

/** Write one decision; returns its consensus sequence number and transaction id. */
export async function logDecision(topicId, role, decision) {
  const { client } = await hederaClient(role);
  const body = JSON.stringify({ v: 1, app: 'leash', ...decision, at: new Date().toISOString() }, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
  if (Buffer.byteLength(body) > 1024) throw new Error(`decision too large for one HCS chunk (${Buffer.byteLength(body)} bytes)`);
  const resp = await new TopicMessageSubmitTransaction().setTopicId(topicId).setMessage(body).execute(client);
  const receipt = await resp.getReceipt(client);
  return { seq: Number(receipt.topicSequenceNumber), txId: resp.transactionId.toString() };
}

/** The topic's messages as the mirror node serves them, decoded. */
export async function readDecisions(topicId, { wantSeq } = {}) {
  for (let i = 0; i < 20; i++) {
    const r = await fetch(`${MIRROR}/topics/${topicId}/messages?limit=100&order=asc`);
    const j = r.ok ? await r.json() : { messages: [] };
    const out = (j.messages || []).map((m) => ({ seq: m.sequence_number, consensusAt: m.consensus_timestamp, payer: m.payer_account_id, ...JSON.parse(Buffer.from(m.message, 'base64').toString('utf8')) }));
    if (!wantSeq || out.some((m) => m.seq >= wantSeq)) return out;
    await sleep(2000);
  }
  throw new Error(`mirror node has not served seq ${wantSeq} of ${topicId}`);
}

/** Close the SDK clients (each holds a network-update timer that keeps node alive). */
export function closeClients() { for (const k of Object.keys(clients)) { clients[k].client.close(); delete clients[k]; } }
