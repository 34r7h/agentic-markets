// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import "../src/ProofPayEscrow.sol";

interface IIdentityFull is IIdentityRegistry {
    function register(string calldata agentURI) external returns (uint256);
}

interface IReputationRead {
    function getSummary(uint256 agentId, address[] calldata clients, string calldata tag1, string calldata tag2)
        external view returns (uint64 count, int128 summaryValue, uint8 summaryValueDecimals);
    function readFeedback(uint256 agentId, address client, uint64 index)
        external view returns (int128 value, uint8 valueDecimals, string memory tag1, string memory tag2, bool isRevoked);
}

interface IUSDC {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
    function DOMAIN_SEPARATOR() external view returns (bytes32);
}

/// Runs against a fork of Celo mainnet (chain 42220): the real ERC-8004 registries and Circle's USDC.
/// Skipped unless CELO_FORK=1:  CELO_FORK=1 forge test --match-contract CeloFork -vv
contract CeloForkTest is Test {
    address constant IDENTITY = 0x8004A169FB4a3325136EB29fA0ceB6D2e539a432;
    address constant REPUTATION = 0x8004BAa17C55a88189AE136b182e5fdA19dE9b63;
    address constant USDC = 0xcebA9300f2b948710d2653dD7B07f33A8B32118C;
    bytes32 constant RECEIVE_TYPEHASH = keccak256(
        "ReceiveWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
    );

    ProofPayEscrow esc;
    uint256 requesterPk = 0xBEEF;
    address requester;
    uint256 verifierPk = 0xA11CE;
    address verifier;
    address worker = makeAddr("workerAgent");
    uint256 agentId;
    bool live;

    function setUp() public {
        if (!vm.envOr("CELO_FORK", false)) return;
        vm.createSelectFork(vm.envOr("CELO_RPC", string("https://forno.celo.org")));
        require(block.chainid == 42220, "not Celo mainnet");
        live = true;
        requester = vm.addr(requesterPk);
        verifier = vm.addr(verifierPk);
        esc = new ProofPayEscrow(IIdentityRegistry(IDENTITY), IReputationRegistry(REPUTATION), 300_000);
        vm.prank(worker);
        agentId = IIdentityFull(IDENTITY).register("https://example.invalid/agent.json");
        deal(USDC, requester, 100e6);
    }

    function _sign(uint256 pk, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    function test_fork_register_fund_release_pays_and_writes_real_8004_feedback() public {
        if (!live) return;
        assertEq(IIdentityRegistry(IDENTITY).ownerOf(agentId), worker);
        assertEq(esc.payeeOf(agentId), worker, "register() sets agentWallet = msg.sender");

        bytes32 task = keccak256("handoff:fork:1");
        vm.startPrank(requester);
        IUSDC(USDC).approve(address(esc), 25e6);
        bytes32 id = esc.fund(task, USDC, 25e6, agentId, verifier, uint64(block.timestamp + 1 days));
        vm.stopPrank();

        bytes32 result = keccak256("deliverable");
        esc.release(id, result, 95, _sign(verifierPk, esc.releaseDigest(id, result, 95)));
        assertEq(IUSDC(USDC).balanceOf(worker), 25e6);

        address[] memory clients = new address[](1);
        clients[0] = address(esc);
        (uint64 count, int128 value,) = IReputationRead(REPUTATION).getSummary(agentId, clients, "proofpay", "");
        assertEq(count, 1, "one feedback entry from the escrow");
        assertEq(value, 95);
        (int128 v1,, string memory t1, string memory t2, bool revoked) = IReputationRead(REPUTATION).readFeedback(agentId, address(esc), 1);
        assertEq(v1, 95);
        assertEq(t1, "proofpay");
        assertEq(t2, "verified-task");
        assertFalse(revoked);
    }

    function test_fork_fund_with_eip3009_authorization_on_real_usdc() public {
        if (!live) return;
        bytes32 task = keccak256("handoff:fork:3009");
        uint64 deadline = uint64(block.timestamp + 1 days);
        bytes32 nonce = esc.fundingNonce(task, USDC, 10e6, agentId, verifier, deadline);
        bytes32 structHash = keccak256(abi.encode(RECEIVE_TYPEHASH, requester, address(esc), 10e6, 0, block.timestamp + 1 hours, nonce));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", IUSDC(USDC).DOMAIN_SEPARATOR(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(requesterPk, digest);

        // A relayer cannot point the requester's authorization at a different verifier.
        vm.prank(makeAddr("relayer"));
        vm.expectRevert();
        esc.fundWithAuthorization(task, USDC, requester, 10e6, agentId, makeAddr("evilVerifier"), deadline, 0, block.timestamp + 1 hours, v, r, s);

        vm.prank(makeAddr("relayer"));
        bytes32 id = esc.fundWithAuthorization(task, USDC, requester, 10e6, agentId, verifier, deadline, 0, block.timestamp + 1 hours, v, r, s);
        assertEq(id, esc.escrowIdOf(requester, task), "the escrow belongs to the signer, whoever relays");
        assertEq(IUSDC(USDC).balanceOf(address(esc)), 10e6);
        assertEq(IUSDC(USDC).balanceOf(requester), 90e6);
    }

    function test_fork_unknown_agent_is_refused() public {
        if (!live) return;
        vm.prank(requester);
        vm.expectRevert(ProofPayEscrow.UnknownAgent.selector);
        esc.fund(keccak256("x"), USDC, 1e6, type(uint128).max, verifier, uint64(block.timestamp + 1 days));
    }
}
