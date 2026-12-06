# Leashed Exchange on Tachi Bitcoin Signet

Leashed Exchange's buyer agent hires sellers it has never met and pays only for the part of the answer that checks out.
This directory runs that market on the EVM of Tachi Bitcoin Signet (`tachi-signet-1`, EVM chain id 1413695561, Cancun
rules, at most 1,000,000 gas per tx), paying gas in signet sats from Tachi VTXOs.

- Contracts: [`ScorePayLite.sol`](../contracts/src/tachi/ScorePayLite.sol) (paid by the score),
  [`LeashLite.sol`](../contracts/src/tachi/LeashLite.sol) (the buyer's spending account) and
  [`LeashTestToken.sol`](../contracts/src/tachi/LeashTestToken.sol); 26 Foundry tests in
  [`contracts/test/tachi/`](../contracts/test/tachi/) (`FOUNDRY_PROFILE=tachi forge test`).
- Scripts (Node ESM, Tachi SDK `@tachibtc/tachi-sdk-ts` 0.3.0 and the Taurus SDKs): `scorepay`, `keygen`, `status`,
  `deposit`, `deploy`, `demo`, and `dryrun`.
- Record: `deployments/tachi-signet.json` gets every tx, each with its hash, explorer link
  (`https://signet.tachibtcscan.com/tx/<hash>`), receipt status, gas used and the sats reserved.

## Paid by the score, on Bitcoin

**Live on `tachi-signet-1` (2026-12-06).** ScorePayLite
[`0x21196006573d9334bCc60ea60f3B2c8F5BEfe919`](https://signet.tachibtcscan.com/tx/6e5c89f3522fad0f8f18e0e4232af57c3a76c151388fcecb9766dc9aedcd0f79) (449,523 gas).
`npm run scorepay` runs one job per seller:

1. It resolves the seller's ENS name under leashed.eth on Sepolia. A name that fails any of the five checks is never
   hired, and the payee comes from the name, not from a config file.
2. The owner funds the seller's price into ScorePayLite (`fund`, about 113k gas).
3. The seller's worker does the job: a signed WETH/USDC TWAP, a best Uniswap v3 route, or a pool report.
4. The service's own checker re-derives the answer from Uniswap v3 on Sepolia and scores it 0 to 100.
5. The buyer agent's key, the contract's verifier, calls `release` (about 61k gas). It pays the seller score% of the
   price and returns the rest to the owner, in one transaction.

Every step is simulated on Tachi with `/tachi_evmCall` before it is broadcast, because a failed Tachi tx still burns its
inputs. After each release the script reads the payee's balance back and fails unless it moved by exactly score% of the
price. Each settlement is then written to Hedera HCS topic
[0.0.11742782](https://hashscan.io/testnet/topic/0.0.11742782) with `chain: "tachi"` (seq 25 to 28), next to the
Sepolia settlements.

| Seller | Price | Score | Paid | Back to the buyer | Transactions |
|---|---|---|---|---|---|
| oracle.leashed.eth | 0.5 LEASHTEST | 100 | 0.5 | 0 | [fund](https://signet.tachibtcscan.com/tx/c0c8d6657f0d1f8ab1c383ef9443b16e923d0e63e35ad41cd3708cf9aab898b2) · [release](https://signet.tachibtcscan.com/tx/9588ba9fcdb0996fc48e77909aa9ebcbeec24cecd4c8ac3008b3b9f439158ff5) |
| oracle-3.leashed.eth | 0.1 LEASHTEST | 100 | 0.1 | 0 | [fund](https://signet.tachibtcscan.com/tx/c0163375a8f86ba19b9042d912f4b3dff0ed0752638959b2988b6cd6b57b13b6) · [release](https://signet.tachibtcscan.com/tx/38a67ae6412f79779a04e8b5761334e5a603f1ba4a14293528ea58191d7e8a20) |
| quant.leashed.eth | 3 LEASHTEST | 100 | 3 | 0 | [fund](https://signet.tachibtcscan.com/tx/4125b8b0213f0ac8332fb04cb9e3edc0bb63bb7eb4680bc9ba217dbd21f0ef7b) · [release](https://signet.tachibtcscan.com/tx/c9fbbd4d144d4aa8af0b5251284b46532d4afb4aa89174c0326aab8681b26328) |
| scout.leashed.eth | 5 LEASHTEST | 100 | 5 | 0 | [fund](https://signet.tachibtcscan.com/tx/ed700f49d1139b9e79f0fbe1cd6b61bfe8ea968aea155d0b7ed6584802fc293b) · [release](https://signet.tachibtcscan.com/tx/0fb41706460a4e98a704633de4e4121330af92c40a40715130bbec172f13a77f) |

Every seller delivered a clean answer this run, so each took the whole price. The partial and zero-score settlements
are on Sepolia, where oracle-2 sold stale prices, was paid 62% and then 0%, and was fired. On Tachi the same rule is in
`ScorePayLite.release`, and `testFuzz_conservation` checks that paid plus refunded equals the escrow for every amount and
score. Tachi has no ERC-8004 registry, so a seller's portable record there is the HCS topic.

## The buyer's spending account: LeashLite

**Live on `tachi-signet-1` (2026-12-05).** LeashLite
[`0x9eac0b60a96de50bbe0725ce211595b06929bdb7`](https://signet.tachibtcscan.com/tx/670c82b4b87801bf4cece1a4a11f1d5e0d0773ccc79257fac9daafe1e1ec8a85)
(746,966 gas) and LeashTestToken `0x08e579c9d33aa41dd426ffbe944bc1977b3850f2`. Every demo beat below ran on chain:
the agent paid 40 under the cap ([tx](https://signet.tachibtcscan.com/tx/04ded8416b91d35f2d18207d0488431160ac7f7a54f5b3258bf827c8c4b5de36)),
was refused 80 more with `CapExceeded` ([tx](https://signet.tachibtcscan.com/tx/70fddfbc6dc8d0206f81a8e7b2e39a7899884adc3da4607a02a735c541131b13)),
filed a request for 250 ([tx](https://signet.tachibtcscan.com/tx/24fa6cfcc580106cfd90aeae13d67b48eca37bc0337c78c1b80588cb515a539c)),
which the owner approved ([tx](https://signet.tachibtcscan.com/tx/4eb99888f70708e2dedbb70e4a13c718d54a33c1eee310775e9c41d28fc487b6)),
and was refused `NotOwner` raising its own cap ([tx](https://signet.tachibtcscan.com/tx/55c933f048137171fd130ef26ae7b824e3139d093de0e0838a2bcffef6bfe7f7))
and approving its own request ([tx](https://signet.tachibtcscan.com/tx/336df363d9b83238e80d181d0a54f1e666332b2724b6497a8bfdec0266eaec9e)).
Every hash, receipt status and gas figure is in `deployments/tachi-signet.json`. Test token only; the keys are the team's.

## What the contract does

`LeashLite` uses the semantics and error names of `contracts/src/LeashPolicy.sol`, cut down for one owner and one agent.

| Who | Can call | Effect |
|---|---|---|
| agent | `pay(token, to, amount, taskId)` | Pays `to` from the leash's balance if today's spend plus `amount` stays within `dailyCap[token]`. Otherwise it reverts with `CapExceeded(spent, amount, cap)`. |
| agent | `request(token, to, amount, taskId, ttl)` | Files a PENDING request that expires after `ttl` (at most 30 days). Nothing moves. |
| owner | `approve(id)` | Pays a PENDING, unexpired request and counts it in today's spend. It may pass the cap: approving is the owner's consent to do so. |
| owner | `cancel(id)` | A PENDING or expired request becomes CANCELLED. Nothing moves. |
| owner | `setDailyCap(token, cap)` | Sets the cap. A token with no cap refuses every `pay`. |
| owner | `setAgent(agent)` | Rotates the agent key, or revokes it with `address(0)`. The owner can never be the agent. |
| owner | `withdraw(token, to, amount)` | Takes funds back out of the leash. |

- The day is the UTC day: `block.timestamp / 1 days`. The spend resets at 00:00 UTC.
- `requestOf(id)` reads EXPIRED once a PENDING request passes its `expiresAt`.
- The agent gets `NotOwner` from every owner function: it cannot raise its cap, approve or cancel its own request,
  rotate itself or withdraw. Everyone but the agent, the owner included, gets `NotAgent` from `pay` and `request`.

## Autonomous and mocked

| Part | Status |
|---|---|
| The cap, the pending lifecycle, expiry and the role checks | **Real.** Enforced by the deployed contract on Tachi's EVM. Every demo step is a broadcast tx with a receipt. |
| The agent's signing | **Autonomous.** `demo.mjs` signs each agent tx with the agent's own key, a separate key from the owner's. The agent's gas comes from a VTXO float the owner pays it in the deploy's third tx. |
| The owner's approve and cancel | **Scripted.** In the demo, the owner key signs them from the same script. In production, a human does this step: the owner. |
| The money | **Mocked.** `LeashTestToken` ("LEASH Test Token (no value)", symbol `LEASHTEST`, 6 decimals) is minted once to the leash and has no other mint. No real asset moves, and the payee is the fixed address `0x…bEEF`. |
| The escrow and reputation of the Sepolia build | **Not here.** The ERC-8004 registries and the ProofPay escrow are not on Tachi, so `approve` pays the payee directly, and `Approved(id, escrowId)` carries the request's `taskId` in `escrowId`. |
| The Claude agent and MCP tools of the Sepolia build | **Not wired to Tachi.** The script plays the agent's calls in a fixed order. |
| Funding | **Human.** The faucet needs a signed-in human and a public X post. The vault path needs L1 signet BTC (see Funding). |

## Security note

- **Keys.** `keygen.mjs` writes `~/.config/proofpay-ethglobal/tachi-signet.key` (a BIP-39 mnemonic, owner key at
  `m/84'/1'/0'/0/0`) and `tachi-signet-agent.key` (a raw secp256k1 key). Each file is mode 600 in a mode-700
  directory, opened with `wx`, so an existing key is never overwritten. The scripts read keys into closures, and only
  public keys and addresses are ever printed or written. `tachi/state/` and `deployments/` hold no key material, and
  `*.key` is gitignored.
- **Two keys, two roles.** The contract's `owner` is immutable, and `setAgent` refuses the owner. A stolen agent key can
  spend at most one day's cap per UTC day and file requests. It cannot approve them, raise the cap, rotate itself or
  withdraw. The owner revokes it with `setAgent(address(0))`.
- **The cap check.** `if (amount > cap || spent > cap - amount) revert CapExceeded` cannot overflow. An unset cap
  is 0 and refuses everything. A fuzz test holds the day's agent spend at or under the cap. Only `approve` can pass the
  cap, and only the owner can call it.
- **Ordering.** State and the spend counter change before the token transfer (checks-effects-interactions). The
  transfer checks the token's return value (`TransferFailed`). A request is paid once: `approve` moves it out of
  PENDING before paying.
- **Requests.** A TTL must be between 1 second and 30 days (`BadTtl`). An expired request can never be approved, only
  cancelled.
- **Gas.** Every deploy and call fits Tachi's 1M gas limit (see below). A test checks that bound from the init code and
  runtime sizes. The scripts simulate each tx on Tachi (`/tachi_evmCall`) before signing. They broadcast only when the
  simulation gives the expected result, and stop otherwise. **A failed tx still applies on Tachi:** it gets receipt
  status 0, spends its inputs and is charged its gas. The demo's refusals are broadcast on purpose, so the chain holds
  the refused tx, at a fixed 120,000 gas limit (at most 120 sats each). `--simulate-refusals-only` skips broadcasting
  them.
- **No retries with new signatures.** `sendEvm` signs once per tx, and an unknown outcome is an error, never a
  re-sign. A TxDeposit is not idempotent (two credit twice), so `deposit.mjs onboard` caches the signed bytes before
  broadcast and re-sends those exact bytes on a retry.
- **Scope.** Signet only, with a test token of no value. The contracts are unaudited.

## Gas on Tachi

The creation figures were measured on Tachi itself (`/tachi_evmCall` with no `to`) and match anvil with
`--hardfork cancun` exactly. Call gas is the maximum over one run of `FOUNDRY_PROFILE=tachi forge test --gas-report`, fuzz inputs included. The build
uses `via_ir` with `optimizer_runs = 1` to keep LeashLite's creation well under the limit.

| Tx | Gas | Limit 1,000,000 |
|---|---|---|
| deploy LeashLite (3,480-byte init code) | 746,966 | ok |
| deploy LeashTestToken (1,488-byte init code) | 342,745 | ok |
| `request` | 138,293 | ok |
| `approve` | 92,476 | ok |
| `pay` | 85,128 | ok |
| `withdraw` | 57,440 | ok |
| `setDailyCap` | 46,076 | ok |
| `setAgent` | 27,842 | ok |
| `cancel` | 27,823 | ok |

The gas price is 1 millisat per gas, the daemon's minimum. Each tx therefore reserves ceil(gasLimit / 1000) sats, and
the unused part comes back as a refund VTXO. The scripts sign `gasLimit = 1.25 × simulated + 10,000`.

The whole deploy and demo reserves at most 2,469 sats. The deploy also pays the agent a 3,000-sat gas float
(`AGENT_FLOAT_SATS`).

## Funding

`node keygen.mjs` prints the addresses. The owner is the only key that needs funding. The agent gets its gas from the
owner's deploy.

The owner's Tachi address is the P2TR address whose output key is the owner's x-only key, untweaked. The daemon's
`/tachi_address` decodes it back to that key, and `keygen.mjs` checks this.

**Recommended: the faucet.** The faucet pays an L1 signet output to the owner's Tachi address, which the daemon reports
as a `claimable` deposit (`/tachi_depositStatus`). Record that outpoint in `tachi/state/vault.json` as the `deposit` and
run `node deposit.mjs onboard`: it signs one TxDeposit for the amount less a 10-sat fee (the mempool refuses a zero-fee
deposit) and waits for the VTXO. This is how the live deploy was funded: 50,000 sats in, 49,990 credited. Send
10,000–20,000 signet sats to the owner's Tachi address
(`tb1pj3kl…ztl25` for the key made at this commit) from <https://faucet.tachibtc.com/signet>. The minimum is about
5,500 sats: 2,469 of gas reserves plus the 3,000-sat float. The faucet needs a human sign-in and a public X post, so
no script can do this step.

**Alternative: the Taurus vault path, from L1 signet BTC.**

1. Send signet BTC to the owner's L1 P2WPKH address (`tb1qq05r…77h0s8`): at least 1,000 sats for the vault plus the L1
   fee.
2. Run `node deposit.mjs vault <sats>`. This creates the owner's 5-of-7 Taurus vault from the validator set
   (`createVault`) and funds it on L1 (`depositToVault`).
3. Once the vault deposit confirms, run `node deposit.mjs status` and then `node deposit.mjs onboard`.

What this path observed and what it cannot do headless:

- A `TxDeposit` envelope has no inputs and does not name the L1 outpoint it claims. `onboard` therefore signs only when
  `/tachi_depositStatus` reports the recorded outpoint as `claimable`. It signs once and reports the outpoint's status
  afterwards.
- Whether the daemon then marks that outpoint `claimed` has not been seen. No L1 coins were available to try it.
- This path still needs signet BTC from an L1 faucet, which is also a human step.
- A vault *open* (`TxVaultOpen`) is not needed for gas, and no script here does one.

## Commands, after funding

```sh
cd tachi
npm ci --ignore-scripts                                  # pinned deps; no install scripts run
(cd ../contracts && FOUNDRY_PROFILE=tachi forge build)   # Cancun artifacts in contracts/out-tachi
node keygen.mjs      # keys already exist: prints the addresses only, writes nothing
# fund the owner's Tachi address from the faucet (see Funding)
node status.mjs      # owner VTXOs > 0
node deploy.mjs      # LeashLite, LeashTestToken, setDailyCap + the agent's gas float, each with its tx link
node demo.mjs        # the five beats; every tx and its receipt status go to deployments/tachi-signet.json
node status.mjs      # the cap, today's spend, the requests (APPROVED and CANCELLED)
```

Before funding, `node dryrun.mjs` checks the following without broadcasting:

- it simulates both deploys on Tachi;
- it simulates a deploy that must revert and checks that Tachi returns the custom error (`OwnerIsAgent()`), which
  the demo's refusal steps depend on;
- it has the daemon decode a signed LeashLite TxDeploy;
- it prints the reserve plan.

`deploy.mjs` is safe to re-run. It skips steps already recorded with status 1.

`demo.mjs` wants a UTC day with no spend yet, so that step 1 is under the cap. A second run on the same day needs
`--force`, and then step 1 may be refused.

## The demo, beat by beat

| # | Signer | Call | Expected |
|---|---|---|---|
| 1 | agent | `pay(token, 0x…bEEF, 40, …)` | allowed, status 1 |
| 2 | agent | `pay(token, 0x…bEEF, 80, …)` | refused: `CapExceeded(40, 80, 100)`, status 0 |
| 3 | agent | `request(token, 0x…bEEF, 250, …, 1 day)` | status 1; `requestOf` reads PENDING |
| 4 | owner | `approve(1)` | status 1; `requestOf` reads APPROVED; the payee holds 290 |
| 5 | agent | `setDailyCap(token, 1,000,000)` | refused: `NotOwner`, status 0 |
| 5 | agent | `request(…, 500, …)`, then `approve(2)` | the request has status 1; the approve is refused: `NotOwner`, status 0 |
| 5 | owner | `cancel(2)` | status 1; `requestOf` reads CANCELLED |

## Tests

Both commands run from `contracts/`:

```sh
FOUNDRY_PROFILE=tachi forge test     # 18 tests: contracts/test/tachi
forge test                           # 36 tests: the default suite plus the tachi suite (the fork test needs its RPC)
```

The size-based creation-gas bound in `test_every_deploy_and_call_fits_tachi_limits` applies only under the `tachi`
profile, because that is the build that gets deployed. The default profile compiles the same sources with 200
optimizer runs and no IR, which makes a larger build that is never deployed to Tachi.
