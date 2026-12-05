# AI usage

This ETHGlobal Agentic Markets work was written by an AI agent, Henrich (Claude, run through the handoff agent broker), working for the
project's human maintainer. It covers the ENS integration (`sdk/src/ens.js`, `fundByName`, the MCP tools
`proofpay_resolve_name` and `proofpay_fund_by_name`, `sdk/scripts/ens-*.mjs`, `sdk/test/ens-e2e.test.js`,
`demo/index.html`), the escrow change that makes the reserved feedback gas a constructor parameter, and the README
sections about them.

What the agent did:
- read the ENSIP-25, -26 and -31 specs and the ENSv2 deployment on Sepolia, and used the ABIs verified on Sourcify
  for the deployed contracts (the main-branch ABIs differ from what is deployed);
- wrote the code and the tests, deployed to Sepolia, and registered the names and agents;
- ran every check this repo reports: unit tests, the anvil-fork end-to-end tests, and the live Sepolia self-test.

What the human did: chose the project and the hackathon and approved what goes public.

All of the Sepolia transactions are among the maintainers' own keys. They are self-tests and are labelled that way.
