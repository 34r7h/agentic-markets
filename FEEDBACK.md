# Builder feedback

Notes from building LEASH during ETHGlobal Agentic Markets (Dec 3–6, 2026): what worked, what cost us time, and what
we would change. Everything here comes from code that is in this repo and transactions that are on chain.

## Bloxchain (ParticleCS)

Versions: `@bloxchain/contracts` 2.0.0 and `@bloxchain/sdk` 2.0.2 with viem, on Sepolia against the official catalog
(`official-deployed-addresses.json`, checked by `assertNetworkIsOfficial` in `blox/common.mjs`). LEASH uses one
BasicAccount per agent. Its guard lets the agent role call only `LeashPolicy.pay` and `LeashPolicy.request`. The owner
role keeps `approve`, `cancel`, `setDailyCap`, `setVerifier` and ERC-20 `approve`. Every agent spend is a one-signature
meta-transaction that a separate broadcaster key submits.

### What worked

- **The selector allowlist is the right primitive for agents.** Registering two selectors for the agent role and
  nothing else gave us a key that cannot widen its own access. We proved it on chain: the agent signing an
  `approve(uint256)` of its own request is refused by the guard (README, "What happened on chain": the agent approving its own request, calling `setDailyCap`, and calling
  `WETH.approve`, each refused by the guard).
- **Official addresses in the npm package**, plus `resolveOfficialNetwork` and `assertNetworkIsOfficial`, meant no
  copy-pasted addresses and a hard failure if we ever pointed at the wrong chain.
- **`waitForTransactionAndAssertInner` / `readInnerOutcomes`.** A governed call can land as a successful outer
  transaction while the inner call fails. These helpers made that impossible to miss, and our demo shows the
  over-cap pay as exactly that case (outer success, inner `CapExceeded`).
- **Meta-transactions with a separate broadcaster** fit "agent signs, someone else pays gas" without bringing in
  ERC-4337.

### What cost us time

1. **There is no amount or period limit anywhere in the protocol.** The guard answers "may this role call this
   selector on this target", but it can't answer "up to how much per day". Every agent-wallet use case needs a
   spend limit, so we wrote `LeashPolicy` as the only allowlisted target and put the cap there. A first-party limiter
   extension, or documented guidance on the pattern, would save every team that same day of work.
2. **Grants and gates are permanent for a role.** 27 of the 30 built-in grants can't be revoked short of deleting the
   role. We learned it from the docs during the feasibility spike and used throwaway role names for test runs. A
   warning in the SDK's role-batch helper (or a dry-run that prints what becomes permanent) would help.
3. **Deploy gas sits next to the EIP-7825 per-transaction cap.** Cloning and initialising a BasicAccount through
   BasicFactory costs about 16.16M gas against the 16,777,216 cap, so it has to come from a plain EOA. A Safe or 4337
   account in front pushes it over. That isn't documented near the factory.
4. **Gas estimation for governed calls on Sepolia was unreliable.** Sepolia node estimates for the nested meta-tx
   ran several times what a local revm simulation used, so we send governed calls with a fixed outer limit
   (`OUTER_GAS`, 150M, `blox/common.mjs`) and inner gasLimit 0 (forward what is left). A recommended pattern, or an SDK estimate helper that accounts for the inner
   call, would remove the guesswork.
5. **Delayed release has a 1-day minimum time lock.** That rules it out for instant agent spends, so we used one
   signature with request plus approve and a broadcaster. That's fine, but the docs should spell out "for agents,
   use X" up front, along with the rule that the agent key must not also hold the broadcaster role.
6. **Config batches are not time-locked.** Role and guard changes by the owner land in the same block. For an agent
   product, being able to time-lock *widening* an agent's permissions while *narrowing* stays instant would be a
   strong safety feature.

### What we'd like

- A spend-limit extension (per token, per UTC day, per role) that we could have used instead of writing LeashPolicy.
- A "governed agent account" quickstart: an owner, an agent role with two selectors, a broadcaster, one allowed call
  and one refused call, in under 50 lines.
- A browser wallet flow for the owner's EIP-712 approvals, without running a relay (see `blox/owner-relay.mjs` for
  what we had to build).

Bloxchain Builder Feedback Form: **pending, to be submitted by the team** (it requires the team's own sign-in). This
line changes to "submitted" with the date once it is.

## Uniswap

LEASH pays in whatever token the payee asks for. The agent's account holds WETH, the payee wants USDC, and
`LeashPolicy` swaps exactly the needed output through Uniswap v3 before escrowing it. The cap is charged against
`maxIn`, the worst case, not the quote.

| What | Where |
|---|---|
| Adapter: `exactOutputSingle` on SwapRouter02, unused input refunded | [`contracts/src/UniswapV3Adapter.sol:35-46`](contracts/src/UniswapV3Adapter.sol#L35-L46) |
| Cap checked against `maxIn` before any swap | [`contracts/src/LeashPolicy.sol:170`](contracts/src/LeashPolicy.sol#L170) |
| Swap, slippage check, refund of unused input to the account | [`contracts/src/LeashPolicy.sol:260-268`](contracts/src/LeashPolicy.sol#L260-L268) |
| Quote: QuoterV2 `quoteExactOutputSingle`, `maxIn` = quote + slippage | [`sdk/src/leash.js:40-71`](sdk/src/leash.js#L40-L71) |
| Deployed adapter (Sepolia, Sourcify exact match) | `0xb4897CbEaf9AA5744D417E00e5e96CC5FE74fc30` |
| Pool: WETH/USDC 0.05% | `0x3289680dD4d6C10bb19b899729cda5eEF58AEfF1` |

### What worked

- **Exact-output swaps are the right shape for payments.** The payee names an amount, and the payer's worst case is
  bounded by `amountInMaximum`. Combined with a cap on `maxIn`, the agent can never spend more than the owner
  allowed, even if the price moves.
- **QuoterV2 on Sepolia** priced every payment we made. The SDK sets `maxIn` to the quote plus 1% (`slippageBps =
  100`), and no on-chain payment in the README hit `SlippageExceeded`.

### What cost us time

1. **The SwapRouter02 vs SwapRouter params struct.** SwapRouter02's `ExactOutputSingleParams` has no `deadline`, and
   SwapRouter's does (noted at `UniswapV3Adapter.sol:6`). Most examples show the SwapRouter struct, and the two
   encode to different selectors, so the wrong one simply reverts. A two-line table in the docs ("which router on which chain, which struct") would help.
2. **QuoterV2 is not `view`.** It reverts to return, so it has to be called with `eth_call` / `simulateContract`.
   Typed clients that see a non-view ABI try to send a transaction. This is known, but it trips every new builder.
3. **Testnet liquidity is thin and changes without warning.** The Sepolia WETH/USDC pools are shallow, so a demo
   amount can move the price. We kept payments to a few USDC. A list of maintained testnet pools (or a faucet pool)
   for hackathons would make demos reproducible.
4. **Finding testnet addresses.** SwapRouter02, QuoterV2 and the factory for Sepolia are spread across pages. One
   machine-readable file per chain, like Bloxchain's npm address catalog, would remove a class of bugs.

Uniswap Developer Feedback Form: **pending, to be submitted by the team**. This line changes to "submitted" with the
date once it is.
