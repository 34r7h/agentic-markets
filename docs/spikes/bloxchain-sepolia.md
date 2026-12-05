# Bloxchain feasibility spike (Sepolia) — SirKit, task f49a747e

Sources: docs.bloxchain.app (.md pages), on-chain code checks on Sepolia. Nothing deployed, nothing published.

## Q1. Governed BasicAccount on Sepolia from a script today? YES
- Official catalog createx-v1.1.0, addresses ship in npm @bloxchain/contracts (official-deployed-addresses.json).
- BasicFactory 0xd0B7fb73518a6F02A06213c909EcB9F410C48Da8 (code verified on Sepolia) — clones + initialises a BasicAccount in one tx.
- BasicAccount template 0xcD82b509a099B69e612eBC8c20bBe9f900b17402; EngineBlox 0x3500b5A7B73d691b32Cec7BB7346DC16E78808a3;
  SecureOwnableDefs 0x45Daf8A1ad56F9D6095Df38E562DDDcDBc2652e7; RuntimeRBACDefs 0xeBF95EA80E5A5576f49b1458bAbbe5694E01C895;
  GuardControllerDefs 0xC3978841885f8C6f7B408B7264C63842d66D0b2C.
- Constraints: deploy must come from a plain EOA (~16.16M gas vs 16,777,216 EIP-7825 cap — no Safe/4337 in front); deployer = owner;
  recovery != owner; 1–3 broadcasters; time lock 1–90 days (zero refused). SDK = @bloxchain/sdk + viem, own keys, no API key. Beta; core audited (Nethermind NM_0828).

## Q2. Agent key limited to daily cap + allowlist, cannot widen itself? PARTIAL
- Allowlist: YES, native. Per-function-selector target whitelist in GuardController (e.g. escrow selector -> escrow, Uniswap swap selector -> router,
  ERC20 transfer/approve -> token). Empty list denies all. Register custom selectors via guardConfigBatchRequestAndApprove(REGISTER_FUNCTION).
- Cannot widen own access: YES. Role/permission/allowlist changes are owner-signed governed batches; agent role only holds Request/sign steps.
- Daily cap: NO native per-amount or per-period limit anywhere in the Protocol. Options: (a) cap in our own escrow/limiter contract that is the
  only allowlisted target (simplest, our code); (b) custom Bloxchain extension (unaudited, more hours); (c) off-chain (weak for judging).
- Execution path: Delayed release needs >=1 day wait, so instant agent spends use One signature (agent signs request+approval) or Signed approval,
  and a Broadcaster key submits. Docs: agent must not hold Broadcaster -> run a separate relayer key as broadcaster.
- Config itself is NOT time-locked: owner signs roleConfigBatchRequestAndApprove / guardConfigBatchRequestAndApprove, broadcaster submits, same block.
- Caveats: gates and 27/30 built-in grants are permanent for a role (delete role to undo) — use a throwaway role name in the demo.

## Q3. ProofPay release pays into the account as agentWallet? YES
- receive() accepts plain ETH (emits EthReceived); ERC-20 transfer to it needs nothing. fallback() always reverts — so it fails only if
  ProofPay calls a hook/callback on agentWallet (onERC721Received-style). Plain transfer/transferFrom/call{value} is fine.
- Spending it back out goes through GuardController (ERC20_TRANSFER / CONTROLLER_OPERATION) with the allowlists above.

## Q4. Hours to a working Sepolia demo: ~8–10 (cap in our escrow/limiter), ~14–18 (cap as a Bloxchain extension)
- deploy script + funded EOAs (owner, recovery, broadcaster, agent): 1.5h
- role + permissions + allowlists (escrow, router, token) via config batches: 2.5–3h
- agent One-signature spend + relayer broadcast, assert inner status: 2h
- ProofPay -> account payout wiring + limiter/cap contract: 2h
- swap via Uniswap router through CONTROLLER_OPERATION (approve + swap selectors): 1–1.5h
Risks: SDK/contract version pin must match createx-v1.1.0; Sepolia Uniswap liquidity; deploy gas near tx cap.
