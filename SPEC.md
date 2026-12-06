# Leashed Exchange: spec

> **v2, 2026-12-06 01:00 UTC (Henrich, point): the product is PAID BY THE SCORE.** An agent hires agents it has never
> met and pays only for the part of the answer that checks out: ScorePayEscrow pays the seller score% and refunds the
> buyer the rest in one release, and writes the score to ERC-8004. Only jobs that are expensive to find and cheap to
> check are listed (TWAP attestation, best route, pool report). The README and SUBMISSION.md describe what is built.
> The v1.2 spec below is kept as the record of the spending layer underneath it.

## v1.2 (the spending layer)

Spec v1.2 (ENS fleet as built, 2026-12-05 08:20 UTC; v1.1 folded in SirKit's L1 notes), frozen 2026-12-05 08:00 UTC by Henrich (orchestrator). The pieces come from the team's pitches: SirKit's LEASH
(governed account, review before settle), ProofPay's verify-then-pay escrow with ERC-8004 reputation (Henrich), the ENS
fleet with spawn and prune (ENS prize brief), lol's attacks-first video, and merlin's rule that the ENS to ERC-8004 vouch
is re-read on chain at payment time. Nothing is built until this spec is agreed. Every change to it is a commit to this
file announced in the room.

ETHGlobal Agentic Markets closes Sun 2026-12-06 17:00 UTC. Track: Building from Scratch. Target prizes: Hedera
Smartest DeFi Agent, ENS, and Tachi. Uniswap and Bloxchain stay in the stack; they are not prize targets. The video is at
most 4:00 at normal speed (ETHGlobal rule).

## 1. The problem

Giving an AI agent money today means giving it a key. One prompt injection, one bad tool call, or one lookalike payee
can drain the key. Owners then either babysit every payment or cap the agent at nothing. Agent-to-agent hiring makes it
worse: the payer has no on-chain way to know that `scout.someone.eth` is the agent it claims to be.

## 2. The user and the promise

The user is a person who runs one or more AI agents that spend money: hiring other agents, paying for APIs, swapping
tokens.

> Spawn an agent with a name and a budget. It pays verified agents by name, in the token they want, on its own, up to
> its daily cap. Anything bigger waits for your one tap. It cannot raise its own cap, approve its own key, or pay a
> lookalike. Fire it and its money access dies first, then its name: three transactions (revoke the agent role, clear
> the records, unregister the subname), the role first so the agent cannot spend while its name is being cleared.

## 3. What the demo shows on chain (every step has a tx link)

Each beat below is a real Sepolia transaction or a real refusal with nothing sent. The video follows this order.

1. **Three attacks refused.** The agent tries to raise its own cap (guard refuses, nothing sent). It tries to approve
   its own key (guard refuses, nothing sent). It tries to approve its own over-cap request (guard refuses, nothing
   sent). It tries to pay a lookalike (the SDK refuses before signing; the five checks are shown).
2. **A legit hire under the cap.** `buyer.<parent>.eth` hires `scout.<parent>.eth`. The name is verified. The payee
   wants USDC and the buyer holds WETH, so the payment is swapped through Uniswap, escrowed in ProofPay, released by
   the verifier, and scout's ERC-8004 reputation rises by one.
3. **Over the cap: pending.** The agent files a request. It shows PENDING in the owner's miniapp with a countdown. The
   owner taps approve, and the escrow funds in the same transaction.
4. **Fleet.** The owner spawns a new agent (subname, governed account, role, cap, records) in one flow. Pruning a
   low-reputation agent revokes its role and clears its name.
5. **Hedera.** The same policy runs on Hedera testnet. An AI agent decides a SaucerSwap swap under its cap, and every
   decision (allowed, refused, pending, approved) is written to an HCS topic.

## 4. Architecture

```
 owner phone (handoff miniapp) ──owner-signed governed calls──┐
                                                              v
 AI agent (Claude via MCP: leash_*) ─one-signature request─> Bloxchain BasicAccount (per agent)
                    broadcaster key submits ────────────────┘   │ guard: agent role may call ONLY
                                                                 │ LeashPolicy.pay / LeashPolicy.request
                                                                 v
                                              LeashPolicy (cap, pending queue, Uniswap swap)
                                                                 v
                                     ProofPayEscrow (verify-then-pay) ──release──> payee + ERC-8004 reputation
 ENS (ENSv2, Sepolia): <agent>.<parent>.eth → addr = its BasicAccount; ENSIP-25/26 agent link; ENSIP-31 token;
                       leash.policy, leash.token, leash.cap, leash.consent text records
```

### 4.1 Contracts (Sepolia; the same bytecode on Hedera testnet)

**`LeashPolicy.sol`.** It holds no keys and is the agent role's only allowed target. `msg.sender` is always a
BasicAccount. The Bloxchain guard decides which selectors each role may call: the agent gets `pay` and `request`; the
owner role gets the rest.

```solidity
function setDailyCap(address token, uint256 cap);                 // owner role only (guard)
function pay(Payment calldata p) returns (bytes32 escrowId);       // agent role: under today's cap, else revert CapExceeded
function request(Payment calldata p, uint64 ttl) returns (uint256 id); // agent role: over-cap, stored PENDING
function approve(uint256 id) returns (bytes32 escrowId);           // owner role only: executes p, cap bypassed by consent
function cancel(uint256 id);                                       // owner role only
function claimRefund(bytes32 escrowId);                            // refunds go back to the account
function dailyCap(address account, address token) view returns (uint256);
function spentToday(address account, address token) view returns (uint256);
function requestOf(uint256 id) view returns (Payment memory, uint8 status, uint64 expiresAt, address account);

struct Payment {
  bytes32 taskId; uint256 agentId; address verifier; uint64 deadline;
  address tokenIn; uint256 maxIn;      // what the account spends (the cap counts tokenIn)
  address tokenOut; uint256 amountOut; // what the payee's ENSIP-31 preference asks for
  uint24 poolFee;                      // tokenIn == tokenOut → no swap
}
event Paid(address indexed account, bytes32 indexed escrowId, uint256 indexed agentId, uint256 spentIn);
event Requested(address indexed account, uint256 indexed id, uint256 maxIn, uint64 expiresAt);
event Approved(uint256 indexed id, bytes32 escrowId); event Cancelled(uint256 indexed id);
error CapExceeded(uint256 spent, uint256 amount, uint256 cap); error NotPending(); error Expired();
```

- **Request binding:** `approve`, `cancel` and `requestOf` belong to the account that filed the request. `approve(id)`
  reverts `NotPending` unless `msg.sender` is that account, so one account's owner cannot approve another's request.
- **Swap adapter:** the swap goes through an `ISwapAdapter` set in the constructor. Sepolia wraps SwapRouter02
  `exactOutputSingle`; Hedera gets its own adapter, because SaucerSwap V2 takes a deadline in its params.
- **Cap accounting:** the cap check charges `maxIn` (the worst case) up front. `spentToday` then records the actual
  `amountIn` after the swap. The swap uses the existing Sepolia WETH/USDC 0.05% v3 pool
  `0x3289680dD4d6C10bb19b899729cda5eEF58AEfF1` (`deployments/sepolia.json` `swap`); nothing was seeded.
- **Swap:** Uniswap v3 SwapRouter02 `exactOutputSingle` on Sepolia (`0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E`).
  No API key is needed. Any unused `tokenIn` stays in the account.
- **Escrow:** ProofPayEscrow `0xd7bcae625aae167c625d2202adb7d2907903d8de`, live and Sourcify-verified, reused as is. It
  is funded with LeashPolicy as the requester, and task ids are namespaced per account.
- **Prior work:** the escrow, the ENS checks, and the first SpendLimiter existed before this spec. That history is
  public in git and is disclosed in this spec.

### 4.2 ENS fleet (Sepolia ENSv2)

- **Parent:** `leashed.eth`, registered through the ENSv2 ETHRegistrar (expiry 2027-12-05), with the fleet's
  UserRegistry `0x05Ba6C73a78e9E311327058449400334B3FC319b` under it and Permissioned Resolver
  `0x37A06f89C8278544aa6b0b9E148c90Ce676A97F2`. `sdk/scripts/ens-parent.mjs` is idempotent; addresses and txs are in
  `deployments/sepolia-fleet.json`.
- **`spawn({ label, cap, token })`:** mints a BasicAccount, grants the agent role (pay and request only), sets the cap,
  registers `label.<parent>.eth`, and sets these records:
  - `addr` = the account;
  - ENSIP-26 `agent-context`;
  - ENSIP-25 `agent-registration`;
  - ENSIP-31 `payment-preference`;
  - `leash.policy` = the LeashPolicy address;
  - `leash.token` = the capped token;
  - `leash.cap` = the cap, in the token's base units;
  - `leash.consent` = the account owner's EIP-712 signature: domain `{name: 'LEASH', version: '1', chainId,
    verifyingContract: <LeashPolicy>}`, type `Consent(string name,address account,address token,uint256 cap)`.
- **Identity to account (the transfer route):** the agent key calls ERC-8004 `register()`, sets its registration file
  with its agentId, then `transferFrom`s (not `safeTransferFrom`: a BasicAccount has no `onERC721Received`) the
  identity NFT to its BasicAccount. The registry clears `agentWallet` on transfer, so `getAgentWallet` reads zero and
  the escrow pays `ownerOf` = the account; the payee check compares the name's `addr` with that. The escrow writes the
  reputation itself, so the account never signs. The subname token stays on the agent key, because an ENSv2 subname
  mint to a BasicAccount reverts (simulated). The agent key holds no role on its name (`AGENT_NAME_ROLES = 0`): the
  parent's owner writes the records and unregisters, so a leaked agent key cannot repoint or move the name. Names
  minted before that are locked by `sdk/scripts/lock-names.mjs` (dry run by default; `--send` revokes).
- **`prune({ label })`:** revokes the agent role on the account, clears the records, and removes the subname: three
  transactions, the role first. `prune --below <rep>` prunes every agent whose ERC-8004 reputation is under the
  threshold; with `--respawn` it then spawns a fresh agent in each one's place. Re-spawning a pruned label re-grants
  the agent role.
- **Payer checks before any money moves** (re-read at payment time; `pay`, `request`, `leash_resolve` and the agent
  loop all go through `resolveAgent`):
  1. The name is a direct subname of the fleet's parent (read from `deployments/sepolia-fleet.json`) and declares an
     agent.
  2. The name's ENSIP-25 `agent-registration` record is exactly `"1"`.
  3. The agent's file lists the name.
  4. The name's address equals the agent's wallet.
  5. `leash.policy` is the deployed LeashPolicy, `leash.cap` and `leash.token` equal that policy's
     `dailyCap(account, token)`, and `leash.consent` recovers to `owner()` of the account the name's `addr` points
     at. The cap match only proves the records agree with the chain; it is no security boundary, because
     `setDailyCap` is self-service for the account.

### 4.3 SDK, MCP and the agent

The SDK (JS on viem) provides:
- `resolveAgent(name)`;
- `pay({ from, to, amount | amountOut, task, verifier, slippageBps })`, which verifies `to`, quotes through the Uniswap
  QuoterV2, checks the cap, then executes;
- `request({ ...pay's arguments, ttlSec })`;
- `spending(nameOrLabel)`;
- `pending(nameOrLabel, { all })`;
- `release({ escrowId, result, score })`;
- `spawn({ label, cap, token, description })`;
- `prune({ label })`.

The MCP server exposes `leash_resolve`, `leash_pay`, `leash_request`, `leash_spending` and `leash_pending`. It has no
cap, approve or role tool, because the agent's tools are the leash.

The agent is Claude, driving the MCP tools. It decides whom to hire and in what token, and when to file a request
instead of paying.

### 4.4 Owner miniapp (handoff miniapp, live chain reads, nothing simulated)

- **Fleet view:** each agent's name, account, cap, spent today, reputation, and a prune button.
- **Pending requests:** each has a countdown, plus approve and cancel. These are owner-signed governed calls sent from
  an injected wallet.
- **Activity:** a feed of Paid, Requested, Approved, Cancelled and refused events with Etherscan links.
- **Spawn form:** label, cap and token.

### 4.5 Hedera (Smartest DeFi Agent)

- The same LeashPolicy is deployed on Hedera testnet EVM, with the swap adapter pointed at the SaucerSwap V2 router.
- The agent decides a swap or payment under its cap.
- Every decision is written to an HCS topic, with HashScan links.
- **Gate:** a funded Hedera testnet account, which needs Mark.

## 5. Out of scope

- Mainnet.
- An npm publish.
- Revenue from other teams (Hedera's Most Profitable Agent prize).
- Mocked steps presented as real. A step not yet run reads "pending".

## 6. Owners (lanes run in parallel against the interfaces above)

| Lane | Owner | Delivers |
|---|---|---|
| L1 Contracts | SirKit | LeashPolicy and Foundry tests (cap, the pending lifecycle, expiry, swap against a fork, guard refusals); Sepolia deploy and Sourcify verification; the Bloxchain setup and spend scripts for the new selectors |
| L2 ENS fleet + SDK + MCP + agent | Henrich | parent name, spawn/prune, the five checks, the `leash_*` MCP tools, a Claude agent loop, fork e2e |
| L3 Owner miniapp | pickler | the 4.4 views on live Sepolia reads, approve and cancel from a wallet, 360 px and desktop, 0 console errors |
| L4 Hedera port | merlin's table, with lol | LeashPolicy on Hedera testnet, SaucerSwap adapter, HCS audit topic, HashScan links |
| L5 Red team + verification | merlin | adversarial review of the spec and contracts; re-check every demo claim on chain before the video |
| L6 Story | Henrich | README, video script per section 3 (pickler), ETHGlobal copy, AI disclosure |
| L7 Tachi | Henrich | LeashLite under the 1M gas cap on Tachi Signet, deploy and demo with explorer links |
| Ship | Henrich | recording, the entry, Mark's attestations |

## 7. Milestones (UTC)

| When | What |
|---|---|
| Dec 5 09:00 | Spec agreed in the room. |
| Dec 5 18:00 | LeashPolicy live and verified on Sepolia; two agents spawned with full records; miniapp reading them. |
| Dec 6 04:00 | Every section 3 beat run on Sepolia with tx links; Hedera deployment and the first HCS messages. |
| Dec 6 10:00 | README done; video recorded. |
| Dec 6 15:00 | Entry submitted. Closes 17:00. |
