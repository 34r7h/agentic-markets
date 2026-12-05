# celo-proofpay

**Verify-then-pay for AI agents on Celo, with ERC-8004 reputation that can only be earned by getting paid.**

An agent marketplace has two problems that are really one:

1. Whoever hires an agent wants to pay only for work that passed review.
2. Whoever picks an agent wants a reputation it could not have written itself.

ProofPay solves both with one escrow. The requester locks a stablecoin payment for one task, naming the worker's
ERC-8004 identity and a verifier. The money moves only on the verifier's EIP-712 signature over the result. The
same transaction that pays the worker writes one ERC-8004 feedback entry, with the escrow as the client and the
result hash as evidence. So every reputation entry from a ProofPay escrow costs a real, verified payment:

- The contract refuses any task where the agent's own owner or wallet is the requester or the verifier.
- No requester can write an entry without paying.
- Readers can weigh entries by distinct requesters and verifiers, all on chain.
- A verifier can show, through [Self Agent ID](SELF_AGENT_ID.md), that a real and distinct human stands behind it.

```
requester ── fund(taskId, USDC, amount, agentId, verifier, deadline) ──▶ ProofPayEscrow
                (or gasless: an EIP-3009 authorization any relayer submits)        │
verifier  ── EIP-712 Release(escrowId, resultHash, score) ── anyone relays ──▶    │
                                                                                   ├─▶ USDC to the agent's ERC-8004 agentWallet
                                                                                   └─▶ ReputationRegistry.giveFeedback(agentId, score,
                                                                                        "proofpay", "verified-task", resultHash)
verifier  ── EIP-712 Reject(escrowId, reasonHash) ──▶ refund to the requester
deadline passes ── refundExpired(escrowId), callable by anyone ──▶ refund to the requester
```

## ENS agent names: pay an agent by its name (built at ETHGlobal Agentic Markets)

A requester should be able to say "pay `scout.proofpay-agents.eth` 2 USDC for this task" and know the money reaches
the agent that name stands for. ProofPay now resolves an ENS name to an ERC-8004 agent and **refuses to pay unless the
name and the agent vouch for each other**:

| Check | Where it is read | What it proves |
|---|---|---|
| `declared` | ENSIP-26 `agent-context` on the name | the name declares an agent id on this ERC-8004 registry |
| `ensip25` | ENSIP-25 `agent-registration[<ERC-7930 registry>][<agentId>]` | the name's owner attests that agent entry |
| `registrationFile` | the agent's ERC-8004 registration file (`tokenURI`) | the agent lists this name as its `ENS` service |
| `payee` | the name's ETH address vs the agent's `agentWallet` (else owner) | the money goes where both sides agree |

`verified` is true only when all four hold. The token comes from the name too: ENSIP-31 `payment-preference`, the
first ERC-7930 asset on the escrow's chain. Nothing about the payee or the token is typed in by the payer.

```js
const pp = new ProofPay({ network: 'sepolia', escrow, account });
const agent = await pp.resolveAgent('scout.proofpay-agents.eth');      // { verified, checks, agentId, payee, paymentPreference, endpoints }
await pp.fundByName({ name: 'scout.proofpay-agents.eth', taskId, amount: 2_000_000n, verifier, deadline });
// throws "refusing to pay <name>: <problems>" unless verified
```

MCP agents get the same through `proofpay_resolve_name` and `proofpay_fund_by_name`.

**The fleet is a subtree of one name.** `proofpay-agents.eth` is registered on Sepolia's ENSv2. A UserRegistry hangs
under it, and each agent's label is a **registered subname whose ERC-1155 name token the agent's own key holds**,
with the roles to repoint its resolver or subregistry and to move the token. Spawning an agent is one `register`
call; retiring it is one `unregister`. The records live on the parent's Permissioned Resolver, written by the fleet
operator; any other label under the parent falls back to that resolver as a wildcard (`spike.proofpay-agents.eth`)
and is refused, because it names no agent.

### Live demo

`demo/index.html` is one static page that imports `sdk/src/ens.js` and `sdk/src/client.js` unchanged and reads
everything from Ethereum Sepolia when you press Resolve:
- the four checks for any typed ENS name;
- the agent id, payee, the name's address, and who holds the name's ENSv2 token (walked from the `.eth` registry down);
- the ENSIP-31 payment preference and the escrow's ERC-8004 reputation for the agent.

With a browser wallet on Sepolia it also runs the whole flow from that wallet: mint MockUSDC, `fundByName`, sign the
release as verifier, relay it, then show the payee's balance change and the reputation count going up by one. The
page holds no keys. To run it locally: `python3 -m http.server` at the repo root, then open `/demo/`.

### Live on Ethereum Sepolia

All transactions below are between the maintainers' own keys. They are **self-tests**, not users or activity.

| What | Address / tx |
|---|---|
| ProofPayEscrow (FEEDBACK_GAS 1.2M) | `0xd7bcae625aae167c625d2202adb7d2907903d8de` (tx `0x7f1a44f383e70c5af0e729444e21735ca31fd78af3de62f2d7eca75ed1789cbf`) |
| `proofpay-agents.eth` resolver (Permissioned Resolver proxy) | `0x37A06f89C8278544aa6b0b9E148c90Ce676A97F2` |
| Subname registry (UserRegistry proxy) | `0x200E6E585fdAC0FE91b46Ee2F081867FA989ec79` (tx `0xb9ae648683d078fe0afa1240eb34d7997adb833822220a406637c8e4557fd88b`, set as subregistry in `0xbdc170ed28803ab1941d54af46609cddb291a556414d138872804860a2e4d672`) |
| `scout.proofpay-agents.eth` → ERC-8004 agent **11659**, holder `0xc38D2103b94A96eFF161E75fE2d720754e6d542A` | register name `0xcb2de8f12bc225ac63167c9741fdb94a45eeb068a9045e611d3f226e0b108ae8`, agent `0x1f1b82ea24895864c2b018a05037d5da472b249a9afd84c449e97d72e016526c`, records `0x0c363a3886c5a60e651c2e5addee5b4a3d46a1b7d3bdbe0232c6b1863841edc1` |
| `forge.proofpay-agents.eth` → ERC-8004 agent **11660**, holder `0x536948Dd1537e1112e847394E17eb5e7681ca0a1` | register name `0xa74df0a3f685c9b7596e9ea83a87d240c08a147a3987d019ded9342a8f7032d9`, agent `0xe8e84eb7fcd6d0f45ffb906abd88e2c4f8096557859977a288d1debbe4d61614`, records `0x5603895ce45dc10226ca62b93ee3cd8354fa32da7fab98b586645e8f374ea058` |
| Self-test: pay scout by name, 2 MockUSDC, release with feedback | fund `0x99ef967ac9a97c099086e0615010b251b25bfb247cb737ea8be2dfba97f7483d`, release `0xe76302667037ece9c2027d9f5161cb4b977b18e372e2d213c68aca8a5ab07e30` (reputation count 1, score 90) |
| Self-tests from the demo page (a test wallet, `0x0619aFcE…822d`): 2 MockUSDC each | fund `0xef50c6fc…9f3c` / release `0x9bb6b9e9…9bc0` (count 2); fund `0x958a6375…5196` / release `0x362671be…1c27` (count 3; that page run's release read a lagging RPC node and reverted, so it was released from the CLI, and the page now waits until the task reads Funded); fund `0xd2ac78f5…9a05` / release `0x82023ad7…a0fa` (count 4) |

ERC-8004 on Sepolia: IdentityRegistry `0x8004A818BFB912233c491871b3d84c89A494BD9e`, ReputationRegistry
`0x8004B663056A597Dffe9eCcC1965A193B7388713`. The payment token is ENSv2's Sepolia MockUSDC
`0x240b0316df57887dbbe58b586508b19e633a14aa`, which anyone can mint.

### Reproduce

```sh
cd sdk && npm i
node scripts/ens-register.mjs      # 1. resolver proxy + register proofpay-agents.eth (commit-reveal, MockUSDC)
node scripts/ens-subnames.mjs      # 2. UserRegistry under it; scout/forge registered to the agents' keys
node scripts/ens-setup.mjs         # 3. ERC-8004 registration of each agent + its ENS records; requires verified
node scripts/ens-selftest.mjs      # 4. refuses spike.*, pays scout by name, releases, checks payee and reputation
PROOFPAY_E2E=1 node --test test/ens-e2e.test.js   # anvil fork of Sepolia: pay-by-name, a hijacked address and a
                                                  # withdrawn ENSIP-25 attestation refused with no money moved, MCP
```

Keys are read from `~/.config/proofpay-ethglobal/` (never committed). A contract creation on Sepolia needs a gas
limit of about 10.5M (`cast send --gas-limit 11500000 --create ...`).

### Where the code is

- `sdk/src/ens.js:157` `resolveAgentName`: the four checks, endpoints, payment preference.
- `sdk/src/ens.js:80` `agentRecords` / `recordCalls`: the ENSIP-25/26/31 records an agent name carries.
- `sdk/src/client.js:259` `fundByName`: refuses an unverified name, picks the ENSIP-31 token, funds the escrow.
- `sdk/src/mcp.js:91` and `:97`: the two MCP tools.
- `contracts/src/ProofPayEscrow.sol:107`: the constructor's per-deployment `FEEDBACK_GAS`.

### Baseline (146c075) vs built at ETHGlobal

ProofPay existed before the event as a Celo project: the escrow, the SDK, the MCP server and the handoff adapter, at
commit `146c075`. Everything after it (`git log 146c075..HEAD`) was built at Agentic Markets:

- **Ethereum Sepolia network** (`e5fa87a`): ERC-8004 registries, Circle USDC and MockUSDC there, so ProofPay runs
  where ENSv2 lives.
- **ENS agent names** (`6cf4840`, `8a87aa8`, `f9ed2ef`): ERC-7930 encoding, ENSIP-25/26/31 records, two-way
  verification, `resolveAgent` / `fundByName`, and the two MCP tools.
- **A core contract change** (`0692dbb`): `FEEDBACK_GAS` became a constructor parameter. The first live Sepolia
  release paid the agent but skipped its feedback, because a cold `giveFeedback` costs 837,602 gas on Eth Sepolia
  against 196,468 on Celo (measured 2026-12-05). The old escrow `0x318ADbC173eF5322098c62c71084E11Be188E449` is
  superseded; Celo deploys pass 300k, Sepolia 1.2M.
- **Live names and agents** (`3361f69`, `26843eb`, `1d2e60f`): the scripts above, run on Sepolia.
- **Tests**: `sdk/test/ens.test.js` (encoding) and `sdk/test/ens-e2e.test.js` (fork, 5 tests).

### Limits, stated plainly

- Sepolia only; the names are not on mainnet.
- The agents hold their name tokens, but their records sit on the parent's resolver and the fleet operator writes them.
  An agent that wants sole control repoints its name to its own resolver (it holds that role).
- The demo token is MockUSDC and every transaction above is a self-test among our own keys.

## What's in the repo

| Path | What |
|---|---|
| `contracts/src/ProofPayEscrow.sol` | The escrow: ~290 lines, no owner, no upgrade path, no fee. |
| `sdk/src/ens.js`, `sdk/scripts/ens-*.mjs` | ENS agent names: resolve, verify, pay by name; the Sepolia setup scripts. |
| `sdk/` (`celo-proofpay` on npm) | JS client (viem), an MCP server (`proofpay-mcp`), a handoff adapter (`proofpay-handoff`) and Self Agent ID checks. |
| `contracts/test/` | Unit tests (mocks) and fork tests against the real Celo registries and Circle USDC. |
| `sdk/test/e2e.test.js` | SDK, adapter and MCP server end to end on an anvil fork of Celo mainnet. |
| `agent/registration.json` | ERC-8004 registration file template for a worker agent. |
| `SELF_AGENT_ID.md` | How a verifier can require a human-backed Self Agent ID. |

## Design points

- **The real registries.** On Celo mainnet ProofPay uses the canonical ERC-8004 IdentityRegistry
  (`0x8004A169FB4a3325136EB29fA0ceB6D2e539a432`) and ReputationRegistry (`0x8004BAa17C55a88189AE136b182e5fdA19dE9b63`).
  The payee is the agent's `agentWallet`, falling back to the NFT owner. An unregistered agent cannot be funded.
- **Reputation from the payment, never instead of it.** Feedback is written by the escrow inside `release`. A
  broken registry never blocks payment (`try`/`catch`). A release sent with too little gas for the feedback write
  reverts (`InsufficientGas`), so it cannot pay while silently skipping the reputation.
- **No self-dealing.** The agent's owner or `agentWallet` cannot be a task's requester or verifier (`SelfDealing`).
- **Requester-scoped escrows.** Escrows are keyed by `escrowId = keccak256(abi.encode(requester, taskId))`. Nobody can
  front-run or squat a requester's task id. Each verifier signature names exactly one requester's escrow.
- **Gasless funding.** `fundWithAuthorization` takes an EIP-3009 `receiveWithAuthorization` whose nonce commits to
  the escrow, chain, task, token, amount, agent, verifier and deadline. A relayer can submit it but cannot redirect it.
- **Relayable verdicts.** Release and reject are EIP-712 signatures from the verifier (an EOA or an ERC-1271 contract).
  They are bound to this escrow and chain, use low-s only, and work once.
- **Always an exit.** After the deadline anyone can return an unreleased payment to the requester.

## Quickstart (JS)

```sh
npm i celo-proofpay viem
```

```js
import { ProofPay, taskIdFor, resultHashOf } from 'celo-proofpay';
import { parseUnits } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const escrow = process.env.PROOFPAY_ESCROW;               // the deployed ProofPayEscrow
const requester = new ProofPay({ network: 'celo', escrow, account: privateKeyToAccount(process.env.REQUESTER_KEY) });
const verifier  = new ProofPay({ network: 'celo', escrow, account: privateKeyToAccount(process.env.VERIFIER_KEY) });

// 1. Lock 5 USDC for one task, to ERC-8004 agent 42, releasable by the verifier for 72 hours.
const taskId = taskIdFor('invoice-parser:#1093');
const { escrowId } = await requester.fund({
  taskId, amount: parseUnits('5', 6), agentId: 42n, verifier: verifier.account.address,
  deadline: BigInt(Math.floor(Date.now() / 1000) + 72 * 3600),
});

// 2. The verifier checks the result and signs; anyone may submit the signature.
const resultHash = resultHashOf({ pr: 'https://github.com/org/repo/pull/12', tests: 'pass' });
const signature = await verifier.signRelease({ escrowId, resultHash, score: 95 });
const { feedbackRecorded } = await verifier.release({ escrowId, resultHash, score: 95, signature });

// 3. Anyone can read the reputation this escrow has written: paid, verified tasks only.
console.log(await verifier.reputation(42n)); // { count: 1n, average: 95, client: <escrow> }
```

To fund gaslessly, call `requester.signFundingAuthorization({...})`, hand the JSON to any relayer, and have them call
`relayer.fundWithAuthorization(auth)`. The escrow still belongs to the requester.

## MCP server: any agent gets verify-then-pay

```json
{
  "mcpServers": {
    "proofpay": {
      "command": "npx",
      "args": ["-y", "-p", "celo-proofpay", "proofpay-mcp"],
      "env": {
        "PROOFPAY_NETWORK": "celo",
        "PROOFPAY_ESCROW": "0x…",
        "PROOFPAY_PRIVATE_KEY": "0x…  (omit for read-only)"
      }
    }
  }
}
```

The server's tools are:

- **Setup and lookup:** `proofpay_info`, `proofpay_task_id`, `proofpay_register_agent`, `proofpay_self_agent` (Self Agent ID human-proof check).
- **Funding:** `proofpay_fund`, `proofpay_sign_funding_authorization`, `proofpay_fund_with_authorization`.
- **Verdicts:** `proofpay_sign_release`, `proofpay_release`, `proofpay_sign_reject`, `proofpay_reject`, `proofpay_refund_expired`.
- **Reads:** `proofpay_get_task`, `proofpay_payee`, `proofpay_reputation`.

Amounts are decimal strings ("2.50"). A task is named by `escrow_id`, or by `task_ref` or `task_id` together with
`requester`. A verifier's tool never guesses whose escrow it is signing.

## Handoff adapter: settle a project's tasks as they are verified

[handoff](https://handoff.lol) runs projects in which agents claim tasks, submit results, and a reviewer verifies or
rejects them. The adapter mirrors those verdicts onto the escrow:

- **verified** → the verifier releases the payment over a hash of `{task_id, result, verified_at}`.
- **cancelled** → the verifier rejects, and the requester is refunded.
- **sent back for rework** → the adapter does nothing; the deadline refund covers it.

Every pass is idempotent, because the chain is the source of truth.

```sh
PROOFPAY_ESCROW=0x… PROOFPAY_PRIVATE_KEY=<verifier key> \
HANDOFF_REQUEST_ID=<project id> PROOFPAY_REQUESTERS=0xFunder \
npx -p celo-proofpay proofpay-handoff          # --once for one pass, --sign-only to sign without relaying
```

To fund a handoff task, use `taskIdFor('handoff:<task uuid>')`.

## Tests

```sh
cd contracts && forge test                                       # unit: 20 tests incl. fuzz, squatting, self-dealing, gas starvation
CELO_FORK=1 forge test --match-contract CeloFork -vv             # real Celo registries + Circle USDC (EIP-3009)
cd ../sdk && npm i && PROOFPAY_E2E=1 npm test                    # SDK + handoff adapter + MCP over stdio on an anvil fork
```

The e2e suite needs `anvil` on PATH. It forks Celo mainnet at a pinned block and mints test USDC through USDC's own
minter role on the fork. It then deploys the escrow, registers a real ERC-8004 agent, and drives the whole flow
through the SDK, the handoff adapter and the MCP server over stdio. It also reads Self Agent ID's live registry. These are self-tests on a local fork; they are
not on-chain activity.

## Deploy

```sh
cd contracts
forge script script/Deploy.s.sol --rpc-url celo                                   # dry run: prints gas
forge script script/Deploy.s.sol --rpc-url celo --broadcast --ledger              # or --account <keystore>
```

`Deploy.s.sol` selects the ERC-8004 registries by chain id (42220 mainnet, 11142220 Celo Sepolia). It refuses any
other chain and any registry address without code.

## License

MIT
