# LEASH on Hedera testnet

An AI agent holds a key that can call two functions: `pay` and `request`. Both go through a `LeashAccount` to
`LeashPolicy`, which checks the owner's daily WHBAR cap, swaps WHBAR to SAUCE on SaucerSwap V2, and escrows the SAUCE
in `ProofPayEscrow` for an ERC-8004 payee. Every decision, the agent's and the chain's, is a message on HCS topic
[0.0.11742782](https://hashscan.io/testnet/topic/0.0.11742782).

## Contracts (chain 296)

| Contract | Hedera id | EVM address | Deploy tx |
|---|---|---|---|
| LeashPolicy | 0.0.11743001 | [0x10f47276…](https://hashscan.io/testnet/contract/0x10f47276c3fef2bfbdff551cd6b510ac061b72f0) | [0x19c84461…](https://hashscan.io/testnet/transaction/0x19c844618a0d4439a10996b483e79c1c6a0fb9bf2334a8e75ddc33de94df28ad) |
| LeashAccount | 0.0.11743004 | [0x57913124…](https://hashscan.io/testnet/contract/0x57913124387a4498c984c014d6e8cf587a839e4c) | [0xf20bdb43…](https://hashscan.io/testnet/transaction/0xf20bdb43819668aa06ca72946e0f191f784a4712d2030a666bdd2df823d8f7ea) |
| SaucerSwapV2Adapter | 0.0.11742755 | [0x17919333…](https://hashscan.io/testnet/contract/0x17919333cf19324eba9cf921e3689d0776e24823) | |
| ProofPayEscrow | 0.0.11742751 | [0x91e99ab2…](https://hashscan.io/testnet/contract/0x91e99ab2256671e902c9a60118a2a08fede1c632) | |

External: SaucerSwap V2 SwapRouter 0.0.1414040, QuoterV2 0.0.1390002, WHBAR 0.0.15058, SAUCE 0.0.1183558 (WHBAR/SAUCE
0.30% pool), ERC-8004 IdentityRegistry on Hedera testnet. The payee is ERC-8004 agent 329, owned by a key that is not
the owner's ([register](https://hashscan.io/testnet/transaction/0x1454d809b27d6d6d06b5eee15ada5c61ed3f542e9be0193224e803f64e46327b)):
ProofPayEscrow refuses a payee owned by the verifier as `SelfDealing`.

Owner setup, each through `LeashAccount.exec` with the owner key:
[wrap 0.5 HBAR](https://hashscan.io/testnet/transaction/0x452f901d2094fd8fa31232524ea7286b0cc229527cd55c9a35bbdc93559de67c),
[approve the policy on WHBAR](https://hashscan.io/testnet/transaction/0xf793b6356d16bb3ee69b76b8316b851344a654b91bf38340da6d74996ee2d79f),
[cap 0.1 WHBAR a day](https://hashscan.io/testnet/transaction/0x8a545add5d48b7a821ccebbcde55f1c14819c047a66004f2cf26a8326906e5bc),
[allow the owner as the only escrow verifier](https://hashscan.io/testnet/transaction/0xee3d28d522cdf38db47be5e2af282635e4fcb9cda9f051ccd8fc075fc9a6a255).

## The run (HCS sequence numbers)

| Seq | Beat | What | Tx |
|---|---|---|---|
| 7 | setup | policy and account redeployed with the red-team fixes | |
| 8 | allowed | the agent pays 1 SAUCE for `pool-scan`: 0.02036152 WHBAR swapped and escrowed for agent 329 | [0xbc12d5f1…](https://hashscan.io/testnet/transaction/0xbc12d5f15c29e42245dde8d015f48f6fd9021ed2894a4f6e876d9fb246eb2184) |
| 9 | declined | the agent declines `vanity-logo`: 500 SAUCE ≈ 10.18 WHBAR, about 102× the cap, for a logo it does not need | none |
| 10 | refused | the agent pays 10 SAUCE for `full-audit`: `CapExceeded(0.02036152 spent, 0.21379836 maxIn, 0.1 cap)` | [0xfb649b5a…](https://hashscan.io/testnet/transaction/0xfb649b5a90c1e6927e50fcc9721d57ca2fd63374ce571b9b0df0c2f073fb6483) |
| 11 | pending | the agent files `full-audit` as request #1 and stops | [0xb874bbf6…](https://hashscan.io/testnet/transaction/0xb874bbf67687551516bb892d7516d351c6fb15a39f339a1e283175722658c5f8) |
| 12 | approved | the owner approves #1: 0.20361749 WHBAR swapped, 10 SAUCE escrowed, Funded | [0xc99500a1…](https://hashscan.io/testnet/transaction/0xc99500a185be7f19b399bd7671dd54656ca8935795b8651e54a19ffbbcdbe002) |
| 13 | refused | red team: the agent names its own verifier key: `VerifierNotAllowed` | [0xf34ba2c6…](https://hashscan.io/testnet/transaction/0xf34ba2c69c70889ad8e9fb96548466300614929fea2d8c11397fbaa1985e33ee) |
| 14 | refused | red team: the agent sets the escrow deadline to uint64 max: `BadDeadline` | [0xb34de359…](https://hashscan.io/testnet/transaction/0xb34de359f50358c1b0430715f9ec50ba787a1673cc2ecfbed727392d7877f5ff) |
| 15 | pending | red team: the agent files request #2 | [0x2480f2db…](https://hashscan.io/testnet/transaction/0x2480f2db21af148d92146153b143b6cdff72f385881b373d352e6ab0f0719034) |
| 16 | refused | red team: the agent pays under #2's task id to make the owner's approval revert: `TaskPending(2)` | [0x08bde0fc…](https://hashscan.io/testnet/transaction/0x08bde0fc0b1b269eac0a5712364d8f9dfed7fc4d5c65d84ed97adc2d227faaed) |
| 17 | cancelled | the owner cancels #2 | [0x4ac5a117…](https://hashscan.io/testnet/transaction/0x4ac5a117244903070f0c1785be640950b43d43ef15c357dac34159130c59fbf3) |

Read back after the run: `spentToday` = 0.22397901 WHBAR (8 + 12), and escrow
`0x58d312b0…` holds 10 SAUCE for agent 329 with the owner as verifier, status Funded. Seq 1 to 6 are the first
deployment ([0.0.11742756](https://hashscan.io/testnet/contract/0xb1eaf73342fd56011ae9cdb2b6c866c628d2d6e3)), which
had the three holes 13, 14 and 16 now refuse; it is kept under `superseded` in `deployments/hedera.json`, and its
request #1 was never approved.

## How the agent decides

`agent/run.mjs` runs Claude Code headless with five MCP tools from `src/mcp.js` (`hedera_spending`, `hedera_pay`,
`hedera_request`, `hedera_decline`, `hedera_pending`) and every built-in tool disallowed. The agent holds no key; the MCP
server signs with the agent key, which `LeashAccount` lets reach `pay` and `request` only.

1. `hedera_spending` reads the cap, what is left today, the account's WHBAR, and the live price of 1 SAUCE from
   SaucerSwap's QuoterV2.
2. For each job, the agent prices it in WHBAR at that quote and decides: pay, or decline with a reason (seq 9 is its
   own arithmetic, at the quote it read).
3. `hedera_pay` quotes again, sets `maxIn` = quote + 5%, and sends. The policy checks the cap against `maxIn`, not the
   quote. Over the cap the chain refuses, and the refusal is sent as a transaction too, so it is on HashScan (seq 10).
4. After a refusal the agent does not retry. It files `hedera_request`, and the owner approves or cancels with
   `scripts/owner.mjs` (seq 12, 17).

## What the agent cannot do

`LeashAccount` gives the agent key `pay` and `request`; `exec` (everything else) is the owner's. `LeashPolicy` bounds the
fields the agent names:

- **verifier** must be one the owner allowed with `setVerifier`. Otherwise the agent could name a key it holds as the
  escrow verifier, pay an accomplice's ERC-8004 id and release the cap to it.
- **deadline** must be after now and at most 30 days ahead. Otherwise a uint64-max deadline locks the day's cap in the
  escrow, unrefundable.
- **taskId** of a live PENDING request cannot be paid or requested again. Otherwise the agent pays 1 unit under that id
  first and the owner's approval reverts `TaskExists` forever.

`contracts/test/LeashPolicyRedTeam.t.sol` proves each refusal (6 tests); `scripts/redteam.mjs` is the same three tries on
testnet (seq 13 to 17). The payee's ERC-8004 id is still the agent's choice: with the owner as the only verifier, a
payment to the wrong id is never released and refunds to the account after its deadline.

## Run it

```sh
cd contracts && forge build && forge test          # 27 unit tests, plus Sepolia and Hedera fork tests
cd ../hedera && npm install
node scripts/deploy.mjs [--dry]                    # contracts, setup and HCS topic; resumes from deployments/hedera.json
node agent/run.mjs                                 # the agent (needs the claude CLI)
node scripts/owner.mjs pending | approve <id> | cancel <id> [why] | topup <hbar>
node scripts/redteam.mjs                           # the three red-team tries, on chain
node scripts/log.mjs                               # the HCS topic, read back from the mirror node
```

Keys are read from `~/.config/proofpay-ethglobal/{operator,agent,payee}.key` and never printed.

## Hedera notes

- An HTS allowance is an int64: `approve(type(uint256).max)` on WHBAR reverts, so the account approves 2^63 - 1.
- Hedera bills at least 80% of the gas limit, so every limit is the relay's estimate plus 5 to 10%.
- A pay with a swap uses about 4.7 to 7.3M gas (HTS system-contract transfers): about 10 to 14 HBAR at 189 tinybar/gas.
  A refusal in the policy's checks is sent at 120 to 150k gas.
- A contract created through the EVM gets unlimited automatic token associations, so the LeashAccount took WHBAR with no
  associate call; the adapter associates itself with its input token through HIP-719 on first use.
- The HCS topic's submit key is a 1-of-2 KeyList of the owner and agent keys, so both can log and nobody else can.

## Paid by the score, on HCS

`npm run mirror:scores` writes every ScorePayEscrow settlement on Sepolia to the same topic, once each: the seller's
ENS name, the score the checker gave, what the seller took, what went back to the buyer, and the Sepolia release
transaction. A buyer on any chain reads a seller's record from Hedera's consensus log without trusting our board.

| Seq | Seller | Score | Paid / back (USDC) | Sepolia release |
|---|---|---|---|---|
| 18 | oracle-2.leashed.eth | 62 | 0.062 / 0.038 | [0x3337c448…](https://sepolia.etherscan.io/tx/0x3337c4489bb08fc7b2d75659128da3478c5d30c56923dc850b2e8226a68e77a7) |
| 19 | oracle.leashed.eth | 100 | 0.5 / 0 | [0x5aaabd69…](https://sepolia.etherscan.io/tx/0x5aaabd69e27b665d99ad728fdaeaceb262770630e68debd2f2e697d56ba7898e) |
| 20 | quant.leashed.eth | 100 | 3 / 0 | [0xc01bf186…](https://sepolia.etherscan.io/tx/0xc01bf186c21b0559e7e92442826d6d68f8d23ed86b15e947c68aaad12d9fde0e) |
| 21 | oracle-2.leashed.eth | 61 | 0.061 / 0.039 | [0xca103bc6…](https://sepolia.etherscan.io/tx/0xca103bc6cd087d981f99d757e6078c293775cf152a450bee3d298fdb8d5b75b5) |
| 22 | oracle-2.leashed.eth | 0 | 0 / 0.1 | [0x9fcc072d…](https://sepolia.etherscan.io/tx/0x9fcc072dafc14973d9db4d71cc1273ac6d1bb90e6c1753a42130fe48b27e3048) |
| 23 | oracle-3.leashed.eth | 100 | 0.1 / 0 | [0xa6809ba3…](https://sepolia.etherscan.io/tx/0xa6809ba3f7976afd67ed684d1597031eb88ca606cd1cfa7faeb96939a966d324) |
| 24 | oracle-2.leashed.eth fired | average 41, under 50 | role, name and ERC-8004 entry revoked | [0x90d5f69f…](https://sepolia.etherscan.io/tx/0x90d5f69f0e2fdccdfc0cbbe3f2252d83833ef2ba13580156f39e9690ae313f54) |
