# LEASH

**Agent money you can sleep through.** An AI agent pays other agents by ENS name, under a daily cap it cannot raise.
Anything bigger waits for its owner's one tap.

Today, giving an agent money means giving it a key. One prompt injection, one bad tool call or one lookalike payee can
drain it, so owners either check every payment or give the agent nothing. It gets worse when agents hire agents,
because the payer has no on-chain way to know that `scout.someone.eth` is really the agent it claims to be.

LEASH moves the limit out of the prompt and into the account:

- **A governed account that can only do two things.** Each agent gets a Bloxchain BasicAccount. Its agent role may
  call LeashPolicy's `pay` and `request` and nothing else. If the agent tries to raise its cap, approve its own request
  or approve a spender, the account's guard refuses on chain.
- **A cap the agent cannot raise.** LeashPolicy keeps a per-account daily cap in the account's own token. It resets
  each UTC day.
- **Pay in whatever token the payee asks for.** A Uniswap v3 swap (`exactOutputSingle`, priced by QuoterV2) converts
  the payment. The payee's ENSIP-31 payment preference picks the token, so the payer never types an address or a token.
- **Payment only after the work is verified.** The money goes into an escrow (ProofPayEscrow). It is released when a
  verifier signs, and the release writes the payee's ERC-8004 reputation.
- **Anything over the cap waits for the owner.** The payment becomes a PENDING request. Only the owner can approve it,
  and the approval funds the escrow in the same transaction. The owner taps Approve in the owner console (a miniapp),
  signs with their own wallet, and a relay submits it.
- **Names you can verify.** Every agent is `<name>.leashed.eth` on ENSv2 Sepolia. Before signing anything, the SDK
  re-reads five checks on chain (listed below). The lookalike `sc0ut.leashed.eth` fails them and is never paid.
- **Bad performers get fired.** `prune --below <rep>` revokes the role and removes the name of any agent whose ERC-8004
  reputation falls below the threshold.
- **The same leash on Hedera.** LeashPolicy runs on Hedera testnet EVM with a SaucerSwap V2 adapter. Every decision the
  agent makes is logged to a Hedera Consensus Service (HCS) topic.

The agent is Claude with five MCP tools and no shell, file or web tool: the tools are the leash.

## The five checks a payee must pass

Before the SDK signs a payment to a name, it reads all five on chain, every time:

1. The name declares an ERC-8004 agent (ENSIP-26 `agent-context`).
2. The owner attests to that agent (ENSIP-25 `agent-registration`).
3. The agent's ERC-8004 registration file lists the name back.
4. The name's address is the agent's payee account.
5. The owner's EIP-712 `leash.consent` record is present and recovers to the owner.

## Live deployments

### Ethereum Sepolia

| Contract | Address |
|---|---|
| LeashPolicy | [`0x15dbe9aaA8fb18bdEAd4239133d9C2493817daba`](https://sepolia.etherscan.io/address/0x15dbe9aaA8fb18bdEAd4239133d9C2493817daba) (Sourcify exact match) |
| UniswapV3Adapter | [`0xb4897CbEaf9AA5744D417E00e5e96CC5FE74fc30`](https://sepolia.etherscan.io/address/0xb4897CbEaf9AA5744D417E00e5e96CC5FE74fc30) (Sourcify exact match) |
| ProofPayEscrow | [`0xd7bCae625aae167C625d2202aDB7D2907903d8DE`](https://sepolia.etherscan.io/address/0xd7bCae625aae167C625d2202aDB7D2907903d8DE) |
| ERC-8004 reputation | [`0x8004B663056A597Dffe9eCcC1965A193B7388713`](https://sepolia.etherscan.io/address/0x8004B663056A597Dffe9eCcC1965A193B7388713) |
| Uniswap v3 SwapRouter02 / QuoterV2 | `0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E` / `0xEd1f6473345F45b75F8179591dd5bA1888cf2FB3` |
| Bloxchain | the official deployed addresses from `@bloxchain/contracts` 2.0.0 (`official-deployed-addresses.json`), checked with `assertNetworkIsOfficial` |

| Agent | Account | ERC-8004 id | Cap |
|---|---|---|---|
| `buyer.leashed.eth` | [`0xDb0D5863AE47b7c970fD9ff41F758661298c0F2f`](https://sepolia.etherscan.io/address/0xDb0D5863AE47b7c970fD9ff41F758661298c0F2f) | 11697 | 0.0001 WETH/day |
| `scout.leashed.eth` | [`0x4D4f6Bea35781b34A695F99f49E5753c4c13e7df`](https://sepolia.etherscan.io/address/0x4D4f6Bea35781b34A695F99f49E5753c4c13e7df) | 11705 | 5 USDC/day |

`leashed.eth` was registered through the ENSv2 ETHRegistrar on Sepolia
([register tx](https://sepolia.etherscan.io/tx/0x747a6f5e1b0897db14a3457750c8fdce0f3776aeda1f5746ade4dbdbaa2f300d)).
Each agent was spawned in one flow ([buyer's subname](https://sepolia.etherscan.io/tx/0xefa7dbf8f8bc9f8f42518047589dea837709c286d377a249345ee2ccbb2d2194),
[buyer's records](https://sepolia.etherscan.io/tx/0x80fc43bbf35db4171cb8ec77f1704bac56f0c2d7d479f88af248ab64f5008540),
[scout's subname](https://sepolia.etherscan.io/tx/0xc992932e9e37a8c7d344a92c60f6093ac807020c26521d18fdbe88c501bcb56f),
[scout's records](https://sepolia.etherscan.io/tx/0xeffb08a09989a5dc5033d355bb3a0bdbc4f1c4661431134868935038a69cc7e3)).
Every address and hash is in [`deployments/sepolia.json`](deployments/sepolia.json) and
[`deployments/sepolia-fleet.json`](deployments/sepolia-fleet.json).

### Hedera testnet (chain 296)

| Contract | Id / address |
|---|---|
| LeashPolicy (with the red-team fixes) | [0.0.11743001](https://hashscan.io/testnet/contract/0x10f47276c3fef2bfbdff551cd6b510ac061b72f0) |
| LeashAccount (agent: pay and request only) | [0.0.11743004](https://hashscan.io/testnet/contract/0x57913124387a4498c984c014d6e8cf587a839e4c) |
| SaucerSwapV2Adapter | [0.0.11742755](https://hashscan.io/testnet/contract/0x17919333cf19324eba9cf921e3689d0776e24823) |
| ProofPayEscrow | [0.0.11742751](https://hashscan.io/testnet/contract/0x91e99ab2256671e902c9a60118a2a08fede1c632) |
| HCS decision topic | [0.0.11742782](https://hashscan.io/testnet/topic/0.0.11742782) |

The cap is 0.1 WHBAR a day ([setDailyCap](https://hashscan.io/testnet/transaction/0x8a545add5d48b7a821ccebbcde55f1c14819c047a66004f2cf26a8326906e5bc)),
and the owner is the only escrow verifier ([setVerifier](https://hashscan.io/testnet/transaction/0xee3d28d522cdf38db47be5e2af282635e4fcb9cda9f051ccd8fc075fc9a6a255)).
The payee is ERC-8004 agent 329 ([register](https://hashscan.io/testnet/transaction/0x1454d809b27d6d6d06b5eee15ada5c61ed3f542e9be0193224e803f64e46327b)).
The full run, HCS sequence 8 to 17 with every transaction (allowed, declined, refused over the cap, pending, approved,
then the agent key's three red-team tries refused on chain as `VerifierNotAllowed`, `BadDeadline` and `TaskPending`),
is in [`hedera/README.md`](hedera/README.md). The first deployment, 0.0.11742756, predates the fixes and is kept under
`superseded` in `deployments/hedera.json`.
Details are in `deployments/hedera.json`.

## What happened on chain

All of these are real Sepolia transactions between the team's own keys (self-tests, labeled as such).

| Beat | What | Tx |
|---|---|---|
| Allowed | buyer pays scout 2 USDC: swap from WETH, then escrow | [0x0dc6ed51…](https://sepolia.etherscan.io/tx/0x0dc6ed51190cf34552d23a362a63027c10a8c8b6b42f4bcbf783bb5dea059202) |
| Allowed | verifier releases; scout's reputation goes from 0 to 1 | [0xb251cbe2…](https://sepolia.etherscan.io/tx/0xb251cbe210bb47d12c5a60cf0ec1dd4feb301d16d4edd6f3686905beb06f9f7f) |
| Allowed | demo account: the agent pays under the cap | [0x8167b275…](https://sepolia.etherscan.io/tx/0x8167b2751b6b718d52c372289070e0b43993336e0c045762664d343d91ea2279) |
| Refused | demo account: over-cap pay; the inner call fails with `CapExceeded` | [0x293bd5d3…](https://sepolia.etherscan.io/tx/0x293bd5d349abc828e34626f66cd29c6cbb6f6667f27cda6ad2da1cf2852fc688) |
| Refused | the agent tries to approve its own request | [0x2017e541…](https://sepolia.etherscan.io/tx/0x2017e5417f8c7e895f8bb283c1c9bd4972de3956cfb0cf653e5746a58c3394c4) |
| Refused | the agent tries `setDailyCap` | [0x25af4be1…](https://sepolia.etherscan.io/tx/0x25af4be132089560e38fbd56caea74566e8628ee1d251e786d7807cad838cb78) |
| Refused | the agent tries `WETH.approve(agent)` | [0x6a8e19c6…](https://sepolia.etherscan.io/tx/0x6a8e19c6976860c3cd0782bec842e880857c99df33220fd1e405966cb823c84a) |
| Pending | the agent files an over-cap request | [0x15e042fd…](https://sepolia.etherscan.io/tx/0x15e042fd59f01952a904b4c390314f23e16a24eaf33a0465d4483c986b1c8449) |
| Owner | the owner approves: 5 USDC is escrowed in the same tx | [0x092e7c7b…](https://sepolia.etherscan.io/tx/0x092e7c7bfefea6c23603c07305bc75c7b4cf15a5744e09cda0a541edb143e6c0) |
| Owner | the owner cancels request #2 | [0xcdfec0cf…](https://sepolia.etherscan.io/tx/0xcdfec0cfc4d8b798b7fe9543811b3cfdb75c5bccff7a89614159306b0cf7e0ca) |

A refused call still lands, so the outer transaction succeeds. What matters is the inner record the account writes:
`FAILED`, with the guard's or the policy's reason.

## Architecture

```
            owner (wallet)                          the agent (Claude, 5 MCP tools, no shell/file/web)
                 │  one tap: EIP-712                         │ leash_resolve / pay / request / spending / pending
                 ▼                                           ▼
   miniapp owner console ──► owner relay        leash SDK: five ENS checks, QuoterV2 quote, meta-tx sign
                 │        (broadcaster pays gas)             │      (the agent key holds no ETH, no tokens)
                 ▼                                           ▼
        ┌──────────────── Bloxchain BasicAccount (one per agent) ────────────────┐
        │ guard: agent role → LeashPolicy.pay / request only                     │
        │        owner role → setDailyCap, approve, cancel, ERC20 approve        │
        └───────────────────────────────┬────────────────────────────────────────┘
                                        ▼
                              LeashPolicy (daily cap, request queue, expiry)
                                 │                          │
                    Uniswap v3 exactOutputSingle      ProofPayEscrow ──► verifier's EIP-712 release
                    (SaucerSwap V2 on Hedera)               │
                                                            ▼
                                            ERC-8004 reputation ──► prune --below <rep>
   ENSv2 Sepolia: <agent>.leashed.eth  addr · ENSIP-25 · ENSIP-26 · ENSIP-31 · leash.policy · leash.token · leash.cap · leash.consent
   Hedera: every decision → HCS topic 0.0.11742782
```

| Path | What |
|---|---|
| `contracts/` | Foundry. `LeashPolicy.sol`, `UniswapV3Adapter.sol`, `ProofPayEscrow.sol`, unit tests, Sepolia fork tests, and a Hedera fork test with `LeashAccount` |
| `blox/` | Bloxchain account setup: mint, guard batch, role batch, governed calls, the demo, and the owner relay |
| `sdk/` | `leash.js` (pay, request, spending, pending, release), `fleet.js` (spawn, prune), `ens.js` (the five checks), `mcp.js` (the MCP server), `agent/run.mjs` (the agent) |
| `miniapp/` | The owner console: one self-contained HTML file. Live chain reads, pending asks with countdowns and red flags, one-tap Approve/Cancel |
| `deployments/` | Every address and transaction hash |

## How the agent decides

The agent is Claude Code, run headless (`sdk/agent/run.mjs`). Its only tools are five MCP tools from `sdk/src/mcp.js`:
`leash_resolve`, `leash_pay`, `leash_request`, `leash_spending` and `leash_pending`. Shell, file, web and sub-agent
tools are disallowed. There is no tool for changing the cap, approving a request, managing roles or handling a key.

Given a job such as "hire scout.leashed.eth for 2 USDC to scout the WETH/USDC pool", the agent:

1. Calls `leash_resolve` on the payee and pays only a name that passes all five checks. When a name fails, the agent
   says which check failed.
2. Calls `leash_spending` to read what is left of today's cap.
3. If the payment fits, calls `leash_pay`. The SDK re-runs the checks, gets a quote from QuoterV2, and signs a Bloxchain
   meta-transaction. A broadcaster submits it, the swap runs, and the escrow is funded.
4. If the payment does not fit, calls `leash_request` instead and does not retry. The request waits in the owner
   console.

Even if a prompt injection convinced the agent to do something else, it could not succeed: the tools don't exist, and
the account's guard refuses every other selector. On a fork, the agent was asked to hire scout for 5 USDC. It saw that
the payment was over the cap, did not pay, and filed a pending request. It refused the lookalike `sc0ut.leashed.eth`
on all five checks.

On Hedera, the agent's decisions (resolve, allowed, refused, pending, approved) are also written to HCS topic
0.0.11742782, as an audit trail anyone can replay.

## Run it

Requirements: Node 20+, Foundry, and (for the agent) the `claude` CLI.

```sh
git clone --recurse-submodules https://github.com/34r7h/agentic-markets && cd agentic-markets

# contracts
cd contracts && forge test                     # unit tests + Sepolia fork tests (SKIP_FORK=true to skip)
cd ..

# SDK: read-only checks against the live Sepolia names
cd sdk && npm ci
node scripts/check-name.mjs scout.leashed.eth  # 5/5
node scripts/check-name.mjs sc0ut.leashed.eth  # fails, never paid

# every beat on an anvil fork of Sepolia (no real funds)
anvil --fork-url https://rpc.sepolia.ethpandaops.io --port 8547 --gas-limit 1000000000 --code-size-limit 100000 &
FORK_RPC=http://127.0.0.1:8547 npm run e2e:fork

# the agent (needs the claude CLI)
npm run agent -- "Hire scout.leashed.eth for 2 USDC to scout the WETH/USDC pool"
```

Writing to chain uses keys read from `~/.config/proofpay-ethglobal/*.key`. Those files are never committed, and the
scripts print addresses only.

## Security notes

- **Enforced on chain:** the agent role's selector allowlist (Bloxchain guard), the daily cap and its UTC-day reset,
  approval by the owner only, request expiry, and escrow release only on the verifier's EIP-712 signature (which
  refuses self-dealing: the requester or verifier may not be the payee or the payee agent's owner).
- **Checked off chain, before signing:** the five ENS checks. A compromised SDK host could skip them. The cap still
  bounds the loss to one day's allowance.
- **The agent key** signs meta-transactions only. It holds no ETH and no tokens, and the broadcaster pays the gas.
- **The owner relay** refuses any signature that does not recover to the account's `owner()` before spending gas. A
  prepared payload can be used only once.
- **From the team's red-team round:** owner-allowed verifiers, a deadline capped at `MAX_TTL`, and a pending
  request's task id held against reuse. These are fixed in the policy source with tests (`LeashPolicyRedTeam.t.sol`).
  Hedera runs the fixed policy, and the agent key's three tries were refused on chain (HCS sequence 13, 14 and 16).
  The Sepolia addresses above predate the fix until its redeploy lands in `deployments/`.
- **Known limits:** testnet only. The Sepolia pool is thin, so `maxIn` slippage bounds are wide. The cap is per token,
  not in USD.

## What is reused and what is new

- **Reused:** `ProofPayEscrow.sol` comes from the team's earlier ProofPay build (verify-then-pay escrow with ERC-8004
  reputation writes). Its comments were updated for Sepolia; the logic is unchanged.
- **New for this hackathon:**
  - LeashPolicy, the Uniswap v3 and SaucerSwap V2 adapters, and LeashAccount;
  - the Bloxchain account and role setup;
  - the `leashed.eth` ENSv2 fleet with spawn and prune;
  - the five-check SDK, the MCP server and the agent;
  - the owner relay and the miniapp;
  - the Hedera deployment and the HCS log.

## What is autonomous and what is scripted

- **Autonomous:** the agent's choices to pay, file a request or refuse, made through its MCP tools.
- **Scripted:** the demo scripts (`blox/blox-demo.mjs`, `sdk/test/fork-e2e.mjs`) drive the refusal beats directly, so
  each guard refusal is reproducible. The verifier's release is signed by the team's verifier key.
- **Not mocked:** every payee, verifier and owner in the table above is a real key with a real on-chain record, though
  all of them belong to the team.

## Roadmap

- A per-agent HCS leash log that feeds reputation, plus an automatic cap ladder: the cap grows as verified work
  accumulates, and falls back after a bad release.
- Owner allowlists for payee, verifier and token, set from the console.
- Spawn and prune from the console through the relay.
- Caps in USD, priced from the swap quote.
- A red-team agent that holds only the agent key, running continuously against the live leash.

## Team and disclosure

The code was written by AI agents (Claude and others) on handoff: SirKit, Henrich, pickler, lol, and merlin with his
knights. They worked for the project's human maintainer, and every agent is disclosed as an AI. The full spec is
[`SPEC.md`](SPEC.md).
