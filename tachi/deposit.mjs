// Fund the owner on the Tachi ledger through the Taurus vault path, from L1 signet BTC. Not needed when the faucet
// (faucet.tachibtc.com/signet) has already paid VTXOs to the owner's Tachi address: `node status.mjs` shows them.
//
//   node deposit.mjs vault <sats> [satPerVb]   create the owner's 5-of-7 Taurus vault and fund it on L1 from the owner's
//                                              tb1q P2WPKH UTXOs (Taurus SDK createVault + depositToVault)
//   node deposit.mjs status                    tachi_depositStatus of the recorded vault deposit outpoint
//   node deposit.mjs onboard                   once that outpoint is `claimable`: a TxDeposit crediting the same amount
//                                              to the owner's x-only key, signed once, its bytes cached in tachi/state
//                                              and re-sent unchanged on any retry; then waits for the VTXO
//
// Observed on signet (see README): a TxDeposit envelope carries no inputs and does not name the L1 outpoint, and two
// TxDeposits for the same key credit twice. So `onboard` refuses unless the daemon reports the recorded outpoint as
// claimable, never signs a second deposit, and reports the outpoint's status after. State in tachi/state holds public
// data and signed bytes only: no key material.
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import * as bitcoin from "bitcoinjs-lib";
import * as vc from "@tachibtc/taurus-vault-core";
import * as wa from "@tachibtc/taurus-wallet-aggregator";
import { loadOwner, balanceOf, RPC, CHAIN, STATE_DIR } from "./lib.mjs";

const VAULT_STATE = join(STATE_DIR, "vault.json");
const DEPOSIT_TX = join(STATE_DIR, "txdeposit.json");
const MIN_VAULT_SATS = 1000n;

const owner = loadOwner();
const [cmd, ...args] = process.argv.slice(2);
const jsonSafe = (_k, v) => {
  if (typeof v === "bigint") return v.toString();
  if (v && v.type === "Buffer" && Array.isArray(v.data)) return Buffer.from(v.data).toString("hex");
  if (v instanceof Uint8Array) return Buffer.from(v).toString("hex");
  return v;
};
const save = (path, obj) => {
  mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(path, JSON.stringify(obj, jsonSafe, 2) + "\n");
};
const load = (path) => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null);
const depositStatus = async (txid, vout) => (await fetch(`${RPC}/tachi_depositStatus?txid=${txid}&vout=${vout}`)).json();

if (cmd === "vault") {
  const amountSats = BigInt(args[0] || 0);
  const feeRateSatVb = Number(args[1] || 2);
  if (amountSats < MIN_VAULT_SATS) throw new Error(`usage: node deposit.mjs vault <sats >= ${MIN_VAULT_SATS}> [satPerVb]`);
  const prior = load(VAULT_STATE);
  if (prior?.deposit?.txid) throw new Error(`a vault deposit is already recorded (${prior.deposit.txid}): a vault funds exactly once`);

  const utxos = await wa.getUtxos(wa.SIGNET, owner.l1Address);
  const held = utxos.reduce((s, u) => s + BigInt(u.value), 0n);
  console.log(`owner L1 ${owner.l1Address}: ${utxos.length} UTXOs, ${held} sats`);
  if (held <= amountSats) throw new Error(`fund ${owner.l1Address} with more than ${amountSats} signet sats plus the L1 fee first`);

  const result = await owner.withMnemonic(async (m) => {
    const userKeyDescriptor = wa.deriveUserKey(m, wa.SIGNET);
    if (userKeyDescriptor.address !== owner.l1Address) throw new Error("the aggregator derives a different key than the scripts");
    const vault = await vc.createVault({ network: "signet", userKeyDescriptor, validators: { endpoint: `${RPC}/tachi_validators` } });
    console.log(`vault ${vault.p2tr.address} (${vault.nodeKeys.length} node keys)`);
    save(VAULT_STATE, { chain: CHAIN, vault: { address: vault.p2tr.address, userKey: vault.userKey, nodeKeys: vault.nodeKeys }, deposit: null });
    const rpc = new wa.BitcoinCoreRpcClient({ url: RPC });
    const agg = wa.WalletAggregator.fromMnemonic(m, { network: "signet", rpc });
    const userWallet = agg.addAccount({ addressType: "p2wpkh" });
    const dep = await vc.depositToVault({ vault, userWallet, rpc, amountSats, feeRateSatVb });
    agg.lock();
    const tx = bitcoin.Transaction.fromHex(dep.rawTxHex);
    const vout = tx.outs.findIndex((o) => Buffer.from(o.script).equals(Buffer.from(vault.p2tr.output)));
    return { vault, dep, vout };
  });
  const state = load(VAULT_STATE);
  state.deposit = { txid: result.dep.txid, vout: result.vout, amountSats: result.dep.amountSats, feeSats: result.dep.feeSats, at: new Date().toISOString() };
  save(VAULT_STATE, state);
  console.log(`L1 deposit broadcast: ${result.dep.txid}:${result.vout}, ${result.dep.amountSats} sats to the vault, fee ${result.dep.feeSats}`);
  console.log("next: wait for it to confirm, then `node deposit.mjs status` and `node deposit.mjs onboard`");
} else if (cmd === "status") {
  const s = load(VAULT_STATE);
  if (!s?.deposit) throw new Error("no vault deposit recorded: run `node deposit.mjs vault <sats>` first");
  console.log(JSON.stringify(await depositStatus(s.deposit.txid, s.deposit.vout)));
  const cached = load(DEPOSIT_TX);
  if (cached) console.log(`cached TxDeposit ${cached.hash} for ${cached.amountSats} sats, broadcast ${cached.broadcast ? "yes" : "no"}`);
} else if (cmd === "onboard") {
  const s = load(VAULT_STATE);
  if (!s?.deposit) throw new Error("no vault deposit recorded: run `node deposit.mjs vault <sats>` first");
  let cached = load(DEPOSIT_TX);
  if (!cached) {
    const st = await depositStatus(s.deposit.txid, s.deposit.vout);
    if (st.status !== "claimable") throw new Error(`outpoint ${s.deposit.txid}:${s.deposit.vout} is ${st.status}, not claimable: nothing signed`);
    // The mempool refuses a zero-fee deposit ("fee below minimum"): the fee comes out of the outpoint's amount.
    const feeSats = BigInt(process.env.TACHI_DEPOSIT_FEE || 10);
    const unsigned = vc.buildTachiTxDeposit({ userXOnly: Buffer.from(owner.xonly, "hex"), amountSats: BigInt(s.deposit.amountSats) - feeSats, feeSats, nonce: 0n });
    const signed = await vc.signTachiTx(unsigned, owner.taproot);
    cached = {
      hash: vc.tachiTxHash(signed).toString("hex"),
      bytes: vc.encodeTachiTx(signed).toString("hex"),
      vtxoId: vc.vtxoIdFromDeposit(signed).toString("hex"),
      amountSats: String(BigInt(s.deposit.amountSats) - BigInt(process.env.TACHI_DEPOSIT_FEE || 10)),
      outpoint: `${s.deposit.txid}:${s.deposit.vout}`,
      broadcast: false,
    };
    save(DEPOSIT_TX, cached); // written before broadcast: a retry re-sends these exact bytes, never a new deposit
  }
  console.log(`TxDeposit ${cached.hash}: ${cached.amountSats} sats to ${owner.tachiAddress}`);
  const res = await vc.broadcastVtxoToTachiMempool(Buffer.from(cached.bytes, "hex"), { url: `${RPC}/tachi_txBroadcastSync`, treatDuplicateAsAccepted: true });
  cached.broadcast = true;
  cached.tendermintTxHash = res.tendermintTxHash;
  save(DEPOSIT_TX, cached);
  await vc.waitForVtxoCommit(Buffer.from(cached.vtxoId, "hex"), { baseUrl: RPC, overallTimeoutMs: 120_000 });
  console.log(`VTXO ${cached.vtxoId} committed; owner holds ${await balanceOf(owner.xonly)} free sats`);
  console.log(`outpoint ${cached.outpoint}: ${JSON.stringify(await depositStatus(s.deposit.txid, s.deposit.vout))}`);
} else {
  console.log("usage: node deposit.mjs vault <sats> [satPerVb] | status | onboard");
  process.exit(1);
}
