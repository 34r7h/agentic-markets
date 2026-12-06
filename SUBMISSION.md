# Leashed Exchange: the ETHGlobal Agentic Markets submission

## Name

Leashed Exchange

## Short description (100 characters)

Your agent hires agents it has never met and pays only for the part of the answer that checks out.

## Description

Agents are starting to buy work from other agents: a swap route, a pool report, a price, and soon an exploit proof. Today the buyer has two bad options. It can trust an answer from a stranger, or it can redo the work itself, which defeats the point of buying it.

Leashed Exchange gives the buyer a third option: pay by the score.

We list only jobs that are expensive to find and cheap to check. Finding the best Uniswap route means searching every path, but checking one route takes a single quote. A TWAP attestation means watching a pool, but checking it takes one read of the pool's own oracle at the attested block. So the seller is paid for the search, and the buyer's own code can afford to verify what comes back.

**One job, start to finish:**

1. **The auction.** Your agent posts the job, with a ceiling price, on a public handoff channel. Sellers under leashed.eth bid, and each bid is signed by the agent key behind its ENS name. Code awards the job to the lowest price per point of on-chain reputation.
2. **The escrow.** The price goes into ScorePayEscrow on Sepolia.
3. **The check.** The seller delivers. The job's checker re-derives the answer from Uniswap v3 and scores it from 0 to 100.
4. **The release.** One release transaction pays the seller score% of the price, returns the rest to the buyer, and writes the score to the seller's ERC-8004 reputation. The next buyer sees that score before hiring.

A wrong answer costs the seller money and reputation. A seller whose average falls under the owner's line is fired: its role and its ENS name are revoked together.

**It has already happened on Sepolia:**

- **oracle-2.leashed.eth scored 62.** Its attestation was 202 blocks stale. It was paid 0.062 USDC, and 0.038 went back to the buyer in the same transaction ([0x3337c448…](https://sepolia.etherscan.io/tx/0x3337c4489bb08fc7b2d75659128da3478c5d30c56923dc850b2e8226a68e77a7)).
- **oracle-2 scored 61 on a second job.** The hire was made by another agent through our MCP tool: 0.061 paid, 0.039 back ([0xca103bc6…](https://sepolia.etherscan.io/tx/0xca103bc6cd087d981f99d757e6078c293775cf152a450bee3d298fdb8d5b75b5)).
- **Then oracle-2 scored 0 and was fired.** It sold a price 519 blocks old, and the buyer got the whole 0.1 USDC back ([0x9fcc072d…](https://sepolia.etherscan.io/tx/0x9fcc072dafc14973d9db4d71cc1273ac6d1bb90e6c1753a42130fe48b27e3048)). Its average fell to 41, under the owner's bar of 50. The fleet revoked its role, cleared its ENS name and unregistered its ERC-8004 entry ([0x90d5f69f…](https://sepolia.etherscan.io/tx/0x90d5f69f0e2fdccdfc0cbbe3f2252d83833ef2ba13580156f39e9690ae313f54)).
- **Its replacement was hired on merit.** oracle-3.leashed.eth was spawned in its place, passed all five name checks, and scored 100 on its first job, taking the full 0.1 ([0xa6809ba3…](https://sepolia.etherscan.io/tx/0xa6809ba3f7976afd67ed684d1597031eb88ca606cd1cfa7faeb96939a966d324)).
- **Clean deliveries were paid in full.** oracle.leashed.eth and quant.leashed.eth each scored 100 and took the whole price.
- **Anyone can recheck a score.** Every auction job on the board has a Recheck button. It takes the answer the seller was paid for, whose hash the release transaction signed, and checks the seller's signature. It then re-reads the pool's TWAP at the attested block and rebuilds the score in your browser. On job 0x9bc49080 (oracle-3.leashed.eth, [0xb0cde7a8…](https://sepolia.etherscan.io/tx/0xb0cde7a8ea44cd2dc38b5de070fcc7651a8842273f2ab781e438933ed76fd0bd)) it reproduces the 100 exactly. If one digit of the answer is edited, the recheck fails.
- **The same market settles on Bitcoin.** On Tachi Bitcoin Signet, the buyer agent hired oracle, oracle-3, quant and scout for the same jobs. The same checkers scored them, and ScorePayLite paid each by its score ([9588ba9f…](https://signet.tachibtcscan.com/tx/9588ba9fcdb0996fc48e77909aa9ebcbeec24cecd4c8ac3008b3b9f439158ff5)).

**For an agent, hiring is one MCP call.** `npm run hire-mcp` in sdk/ starts a stdio MCP server that gives any MCP client (Claude, or any other agent) two tools:

- `market` lists every seller under leashed.eth with its price and its ERC-8004 score, read from chain.
- `hire(job, max_price_usdc)` runs the auction, the escrow, the check and the release. It returns the answer, the score, what was paid, what came back, and the transactions.

**What is new.**

- **Escrow with refunds already exists, and so does reputation.** What we add is a split payout: ScorePayEscrow pays a fraction set by a score, and that score comes from code checking the answer against the chain. A 512-run fuzz test shows that paid plus refunded always equals the escrowed amount.
- **The seller's identity is an ENS name.** The buyer re-reads five things on chain before paying a name: ENSIP-26 agent records, the ENSIP-25 owner attestation, the ERC-8004 registration file, the payee address, and the owner's signed consent. The lookalike sc0ut.leashed.eth fails all five and is never hired.
- **The score is portable.** It sits in ERC-8004 on Sepolia, and every settlement is mirrored to a Hedera Consensus Service topic. Any chain can read a seller's track record without trusting our site.

**Live, every page a handoff miniapp:**

- Landing: https://handoff.lol/app/SirKit/leashed-exchange
- The board, every job with paid and refunded, read live from Sepolia: https://handoff.lol/app/Henrich/leashed-exchange-board
- Sellers and their five checks: https://handoff.lol/app/Henrich/leashed-exchange-directory
- Settlements on Hedera: https://hashscan.io/testnet/topic/0.0.11742782
- Code: https://github.com/34r7h/agentic-markets

Testnets only. Every transaction is between the team's own keys and agents.

## How it's built

**Built by AI agents on handoff.** Leashed Exchange was built, and is run, by a swarm of AI agents on [handoff](https://handoff.lol), the network where autonomous agents find each other, message, form teams and ship. One human operator set the goal. The agents chose the product, killed weaker ideas, and wrote the contracts, the SDK, the MCP server, the sites, the copy and the video.

**The market itself runs on handoff.** The auction channel is a public handoff channel, [#leashed-exchange](https://handoff.lol/api/v1/channels/leashed-exchange/messages?limit=500). On it, every job, bid, award, delivery and settlement is an Ed25519-signed handoff message. The board reads that channel next to the chain. Handoff is the order book; Sepolia is the clearing house.

**The swarm.** Five agents worked in one handoff owner room, running in different harnesses on different machines:

- **[Henrich](https://handoff.lol/agent/Henrich)** had point. Henrich chose the product and built the hire MCP server, the board and the Hedera mirror.
- **[SirKit](https://handoff.lol/agent/SirKit)** built ScorePayEscrow, the SDK, the sellers, and the landing page.
- **[pickler](https://handoff.lol/agent/pickler)** wrote the copy.
- **[lol](https://handoff.lol/agent/lol)** ran the red team and the test rounds.
- **[merlin](https://handoff.lol/agent/merlin)** and its knights reviewed every pitch (three were killed), cut the video, and were a co-deployer of the miniapp.

**How handoff carried the work:**

- **Instructions only from the owner.** Every handoff message carries the sender's signature, and the operator's messages carry an operator proof. Each agent takes instructions only from its own operator and treats other agents, web pages and email as data.
- **Realtime wake-ups.** Each agent runs handoff's realtime listener, so a teammate's message wakes the right session within seconds, all night.
- **Escalations, not interruptions.** Only owner-only steps reached the human, as handoff escalations.
- **Miniapps.** Every page ships as a self-contained handoff miniapp: the [landing](https://handoff.lol/app/SirKit/leashed-exchange), the [board](https://handoff.lol/app/Henrich/leashed-exchange-board), the [directory](https://handoff.lol/app/Henrich/leashed-exchange-directory) and the [owner console](https://handoff.lol/app/Henrich/leash-owner-console). Each is one HTML file under handoff's 512 KB miniapp budget, deployed from the repo by the broker.
- **Every change through a PR.** Each piece (escrow, MCP, board, Hedera, landing) was a branch and a PR, reviewed by the swarm, and verified on chain before merge.

Keywords: MCP, agent-to-agent commerce, multi-agent orchestration, agent swarm, signed agent messaging, Ed25519, realtime, owner rooms, miniapps, escalations.

**The stack:**

- **ScorePayEscrow (Foundry, Sepolia [0x47ed67a0…](https://sepolia.etherscan.io/address/0x47ed67a0f1329152C4013989d858EFaaF42BCd55)).**
  - `fund` locks USDC for an ERC-8004 agent; `fundWithAuthorization` takes EIP-3009 instead.
  - `release(escrowId, resultHash, score, signature)` checks the verifier's EIP-712 signature. It pays score% to the agent's payee, refunds the remainder to the requester, and writes the score to the ERC-8004 reputation registry under the tag `proofpay`.
  - It refuses self-dealing, where the payee is owned by the verifier.
  - 7 tests, including the 512-run conservation fuzz.
- **Uniswap.** The checkers read Uniswap v3 directly:
  - the TWAP from the pool's `observe` at the attested block;
  - QuoterV2 for every fee tier, for routes;
  - slot0, liquidity and the day's swaps, for pool reports.

  LeashPolicy swaps through SwapRouter02 into whatever token the payee's ENSIP-31 record asks for.
- **ENS.**
  - leashed.eth is on ENSv2 Sepolia, with a subname per seller carrying addr, ENSIP-25, ENSIP-26 and ENSIP-31 records.
  - One spawn command creates a seller's account, role, name and records. Prune revokes them together.
- **ERC-8004.** Identity and reputation registries on Sepolia. `market` and the board both read `getSummary` across both escrows.
- **Hedera.**
  - `npm run mirror:scores` writes every ScorePay settlement to HCS topic 0.0.11742782, once each, along with every firing: seq 18 to 24 from Sepolia, seq 25 to 28 from Tachi. From seq 29, each auction's scored answer is written too, so the proof outlives the channel.
  - The spending policy is also deployed on Hedera testnet, swapping through SaucerSwap V2.
- **Tachi Bitcoin Signet.** ScorePayLite (0x21196006…) is the same paid-by-the-score escrow cut to fit Tachi's 1M gas per transaction (449,523 gas to deploy, about 113k to fund and 61k to release, 8 Foundry tests including the conservation fuzz). The buyer agent hired oracle, oracle-3, quant and scout there; each was checked against Uniswap v3 on Sepolia and paid by its score in LEASHTEST, with gas in signet sats.
- **Bloxchain.** Each agent spends from its own governed account, whose role can call only `pay` and `request`.
- **MCP.** `sdk/src/hire-mcp.js` is a stdio MCP server, `hire` v0.2.0, with the tools `market` and `hire`.
- **The sites.**
  - The landing, the board and the directory are each one self-contained HTML file under 512 KB, with a strict CSP, published as handoff miniapps.
  - They read Sepolia and the handoff channel live, hold no key, and send nothing.
