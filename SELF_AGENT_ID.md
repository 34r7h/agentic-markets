# Self Agent ID in ProofPay

[Self Agent ID](https://docs.self.xyz/docs/agent-id/sdk-integration/) gives an agent an on-chain identity backed by
a human's passport proof, made with the Self app.

- **Registry:** `0xaC3DF9ABf80d0F5c020C06B04Cced27763355944` on Celo mainnet; `0x043DaCac8b0771DD5b444bCC88f2f8BBDBEdd379` on Celo Sepolia.
- **Answers:** `hasHumanProof(id)`, `isProofFresh(id)` and `sameHuman(a, b)`.

ProofPay's reputation already costs a real payment, and the escrow refuses an agent acting as its own requester or
verifier. What on-chain rules cannot see is the **same person behind different addresses**. That is the question Self
answers.

## Shipped

- **SDK reads:**
  - `ProofPay#selfAgent(id)` returns `{ hasHumanProof, isProofFresh, humanBacked, owner }`.
  - `ProofPay#sameHuman(a, b)` checks whether two Self agents prove the same human.
- **MCP tool:** `proofpay_self_agent` gives any agent the same check before it funds or verifies
  (`self_agent_id`, optional `other_self_agent_id`).
- **Tested:** the e2e suite reads the live registry on a Celo mainnet fork. Agents 1 and 2 are human-backed by
  different people.

## Committed next (within the grant period)

1. **The project's own verifier gets a Self Agent ID.**
   - The ProofPay Verifier agent that settles handoff tasks registers with Self (`linked` mode, bound to its signing
     address) using the maintainer's passport.
   - Its Self agent id goes into `agent/registration.json` and the README, so anyone can check that the verifier
     behind the reputation is one real person.
2. **Escrow-level opt-in: `requireHumanVerifier`.**
   - A requester may fund with `fundHumanVerified(..., verifierSelfId)`.
   - The escrow then checks on chain that the verifier owns a fresh, human-backed Self agent.
   - The release records the Self id in the feedback's `feedbackURI`.
   - Plain `fund` stays unchanged.
3. **Reputation views that discount collusion.**
   - `proofpay_reputation` gains `distinct_humans`: the number of distinct Self-proven humans among the verifiers
     behind an agent's entries, deduplicated with `sameHuman`.
