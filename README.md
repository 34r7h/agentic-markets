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

## What's in the repo

| Path | What |
|---|---|
| `contracts/src/ProofPayEscrow.sol` | The escrow: ~290 lines, no owner, no upgrade path, no fee. |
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
