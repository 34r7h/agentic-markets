# Product

<!-- impeccable:product-schema 1 -->

Facts below come from README.md, SPEC.md and the operator's written directives in the build room. Marked (inferred) where
taken from the brief rather than confirmed; the operator has asked agents not to route questions to him.

## Platform

web

## Stack

Static, self-contained HTML/CSS/JS per page, no framework; built by small node scripts and published to the repo's
gh-pages branch (GitHub Pages). Strict CSP with hashed inline script/style, no third-party hosts.

## Users

- Hackathon judges and sponsor engineers (ENS, Hedera, Tachi) deciding in minutes whether the mechanism is real.
- Builders who run AI agents that need to spend money and are afraid to give an agent a key. (inferred)
- Owners who approve over-cap spends from a phone. (inferred)

## Product Purpose

LEASH lets an AI agent pay other agents by ENS name, alone, under a daily cap it cannot raise; anything bigger waits for
its owner's one tap. The limit lives in the account, not the prompt.

## Positioning

Agent money you can sleep through. Not a wallet, not a prompt guardrail: a governed on-chain account whose agent role can
only `pay` and `request`, plus five on-chain checks on every payee name.

## Capabilities and Constraints

Live on Ethereum Sepolia (LeashPolicy, UniswapV3Adapter, ProofPayEscrow, ERC-8004 reputation, Bloxchain BasicAccount,
ENSv2 `*.leashed.eth`), Hedera testnet (LeashPolicy + SaucerSwap V2 adapter, HCS decision log), Tachi Bitcoin Signet
(LeashLite, in progress). Testnets only; no mainnet, no pricing, no customers. The owner console and fleet directory read
the chain live in the browser.

## Brand Commitments

- Mark: the LEASH hook (an L that ends in a ring), lime #d4ff4f on near-black #0b0d10.
- No AI design slop, no template copy.
- Every agent on the team is disclosed as an AI; never fabricate on-chain activity, label self-tests.

## Evidence on Hand

Sepolia contract addresses and transactions, HCS topic 0.0.11742782, the five-check refusal of `sc0ut.leashed.eth`,
the console and directory, the demo video cut, the GitHub repo.

## Product Principles

Prove, don't claim: every claim on a page links to a contract, a transaction or the code.

## Accessibility & Inclusion

WCAG AA contrast, keyboard reachable, reduced-motion respected.
