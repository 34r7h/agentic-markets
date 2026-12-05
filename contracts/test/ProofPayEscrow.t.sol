// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import "../src/ProofPayEscrow.sol";
import "./Mocks.sol";

contract ProofPayEscrowTest is Test {
    MockIdentity idr;
    MockReputation rep;
    MockToken usd;
    ProofPayEscrow esc;

    address requester = makeAddr("requester");
    address owner = makeAddr("agentOwner");
    address wallet = makeAddr("agentWallet");
    uint256 verifierPk = 0xA11CE;
    address verifier;
    uint256 constant AGENT = 7;
    bytes32 constant TASK = keccak256("handoff:task:1");
    bytes32 constant RESULT = keccak256("result bytes");
    bytes32 ID; // the requester's escrow for ID

    function setUp() public {
        idr = new MockIdentity();
        rep = new MockReputation();
        usd = new MockToken();
        esc = new ProofPayEscrow(IIdentityRegistry(address(idr)), IReputationRegistry(address(rep)), 300_000);
        verifier = vm.addr(verifierPk);
        idr.set(AGENT, owner, wallet);
        usd.mint(requester, 1_000e6);
        vm.prank(requester);
        usd.approve(address(esc), type(uint256).max);
        ID = esc.escrowIdOf(requester, TASK);
    }

    function _fund(uint256 amount) internal {
        vm.prank(requester);
        esc.fund(TASK, address(usd), amount, AGENT, verifier, uint64(block.timestamp + 1 days));
    }

    function _sign(uint256 pk, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    function test_fund_locks_the_payment() public {
        _fund(50e6);
        assertEq(usd.balanceOf(address(esc)), 50e6);
        assertEq(usd.balanceOf(requester), 950e6);
        (address rq,,uint256 amt, uint256 aid, address vf,, ProofPayEscrow.Status st) = esc.tasks(ID);
        assertEq(rq, requester); assertEq(amt, 50e6); assertEq(aid, AGENT); assertEq(vf, verifier);
        assertEq(uint8(st), uint8(ProofPayEscrow.Status.Funded));
    }

    function test_release_pays_the_agent_wallet_and_records_feedback() public {
        _fund(50e6);
        bytes memory sig = _sign(verifierPk, esc.releaseDigest(ID, RESULT, 92));
        vm.prank(makeAddr("anyRelayer"));
        esc.release(ID, RESULT, 92, sig);
        assertEq(usd.balanceOf(wallet), 50e6);
        assertEq(usd.balanceOf(address(esc)), 0);
        assertEq(rep.count(), 1);
        (uint256 aid, int128 val, bytes32 h, address client) = rep.feedback(0);
        assertEq(aid, AGENT); assertEq(val, 92); assertEq(h, RESULT); assertEq(client, address(esc));
    }

    function test_release_falls_back_to_owner_when_no_wallet() public {
        idr.set(AGENT, owner, address(0));
        _fund(10e6);
        esc.release(ID, RESULT, 100, _sign(verifierPk, esc.releaseDigest(ID, RESULT, 100)));
        assertEq(usd.balanceOf(owner), 10e6);
    }

    function test_release_refuses_a_non_verifier_signature() public {
        _fund(10e6);
        bytes memory sig = _sign(0xB0B, esc.releaseDigest(ID, RESULT, 90));
        vm.expectRevert(ProofPayEscrow.BadSignature.selector);
        esc.release(ID, RESULT, 90, sig);
    }

    function test_release_refuses_a_signature_over_a_different_result() public {
        _fund(10e6);
        bytes memory sig = _sign(verifierPk, esc.releaseDigest(ID, RESULT, 90));
        vm.expectRevert(ProofPayEscrow.BadSignature.selector);
        esc.release(ID, keccak256("other result"), 90, sig);
    }

    function test_release_cannot_run_twice() public {
        _fund(10e6);
        bytes memory sig = _sign(verifierPk, esc.releaseDigest(ID, RESULT, 90));
        esc.release(ID, RESULT, 90, sig);
        vm.expectRevert(ProofPayEscrow.NotFunded.selector);
        esc.release(ID, RESULT, 90, sig);
    }

    function test_release_refuses_high_s_signatures() public {
        _fund(10e6);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(verifierPk, esc.releaseDigest(ID, RESULT, 90));
        uint256 n = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
        bytes32 s2 = bytes32(n - uint256(s));
        uint8 v2 = v == 27 ? 28 : 27;
        vm.expectRevert(ProofPayEscrow.BadSignature.selector);
        esc.release(ID, RESULT, 90, abi.encodePacked(r, s2, v2));
    }

    function test_score_over_100_is_refused() public {
        _fund(10e6);
        bytes memory sig = _sign(verifierPk, esc.releaseDigest(ID, RESULT, 101));
        vm.expectRevert(ProofPayEscrow.BadParams.selector);
        esc.release(ID, RESULT, 101, sig);
    }

    function test_a_broken_reputation_registry_never_blocks_payment() public {
        rep.setBroken(true);
        _fund(10e6);
        esc.release(ID, RESULT, 80, _sign(verifierPk, esc.releaseDigest(ID, RESULT, 80)));
        assertEq(usd.balanceOf(wallet), 10e6);
        assertEq(rep.count(), 0);
    }

    function test_release_with_too_little_gas_for_feedback_reverts_instead_of_skipping_it() public {
        _fund(10e6);
        bytes memory sig = _sign(verifierPk, esc.releaseDigest(ID, RESULT, 90));
        (bool success,) = address(esc).call{gas: 150_000}(abi.encodeCall(esc.release, (ID, RESULT, 90, sig)));
        assertFalse(success);
        (,,,,,, ProofPayEscrow.Status st) = esc.tasks(ID);
        assertEq(uint8(st), uint8(ProofPayEscrow.Status.Funded));
        assertEq(usd.balanceOf(wallet), 0);
        esc.release{gas: 600_000}(ID, RESULT, 90, sig);
        assertEq(usd.balanceOf(wallet), 10e6);
        assertEq(rep.count(), 1);
    }

    function test_reject_refunds_the_requester() public {
        _fund(10e6);
        bytes32 why = keccak256("tests fail");
        esc.reject(ID, why, _sign(verifierPk, esc.rejectDigest(ID, why)));
        assertEq(usd.balanceOf(requester), 1_000e6);
        bytes memory sig = _sign(verifierPk, esc.releaseDigest(ID, RESULT, 90));
        vm.expectRevert(ProofPayEscrow.NotFunded.selector);
        esc.release(ID, RESULT, 90, sig);
    }

    function test_refund_expired_only_after_the_deadline() public {
        _fund(10e6);
        vm.expectRevert(ProofPayEscrow.TooEarly.selector);
        esc.refundExpired(ID);
        vm.warp(block.timestamp + 1 days + 1);
        esc.refundExpired(ID);
        assertEq(usd.balanceOf(requester), 1_000e6);
    }

    function test_fund_refuses_an_unregistered_agent() public {
        vm.prank(requester);
        vm.expectRevert(ProofPayEscrow.UnknownAgent.selector);
        esc.fund(TASK, address(usd), 1e6, 999, verifier, uint64(block.timestamp + 1));
    }

    function test_fund_refuses_a_reused_task_id() public {
        _fund(1e6);
        vm.prank(requester);
        vm.expectRevert(ProofPayEscrow.TaskExists.selector);
        esc.fund(TASK, address(usd), 1e6, AGENT, verifier, uint64(block.timestamp + 1 days));
    }

    function test_a_squatter_cannot_occupy_or_redirect_a_requesters_task_id() public {
        address squatter = makeAddr("squatter");
        usd.mint(squatter, 1e6);
        vm.startPrank(squatter);
        usd.approve(address(esc), type(uint256).max);
        bytes32 squatId = esc.fund(TASK, address(usd), 1e6, AGENT, squatter, uint64(block.timestamp + 1 days));
        vm.stopPrank();
        assertTrue(squatId != ID, "the same task id under another requester is another escrow");

        vm.prank(requester);
        bytes32 id = esc.fund(TASK, address(usd), 10e6, AGENT, verifier, uint64(block.timestamp + 1 days));
        assertEq(id, ID);
        (address rq,,,, address vf,,) = esc.tasks(ID);
        assertEq(rq, requester);
        assertEq(vf, verifier, "the squatter's verifier never governs the requester's money");

        // The squatter's own verifier signature cannot release the requester's escrow.
        bytes memory forged = _sign(uint256(keccak256("squatter key")), esc.releaseDigest(ID, RESULT, 90));
        vm.expectRevert(ProofPayEscrow.BadSignature.selector);
        esc.release(ID, RESULT, 90, forged);
        esc.release(ID, RESULT, 90, _sign(verifierPk, esc.releaseDigest(ID, RESULT, 90)));
        assertEq(usd.balanceOf(wallet), 10e6);
    }

    function test_an_agent_cannot_fund_or_verify_its_own_task() public {
        usd.mint(owner, 10e6);
        usd.mint(wallet, 10e6);
        uint64 dl = uint64(block.timestamp + 1 days);
        // The agent's owner or wallet as requester ...
        vm.startPrank(owner);
        usd.approve(address(esc), type(uint256).max);
        vm.expectRevert(ProofPayEscrow.SelfDealing.selector);
        esc.fund(TASK, address(usd), 1e6, AGENT, verifier, dl);
        vm.stopPrank();
        vm.startPrank(wallet);
        usd.approve(address(esc), type(uint256).max);
        vm.expectRevert(ProofPayEscrow.SelfDealing.selector);
        esc.fund(TASK, address(usd), 1e6, AGENT, verifier, dl);
        vm.stopPrank();
        // ... or as verifier.
        vm.startPrank(requester);
        vm.expectRevert(ProofPayEscrow.SelfDealing.selector);
        esc.fund(TASK, address(usd), 1e6, AGENT, owner, dl);
        vm.expectRevert(ProofPayEscrow.SelfDealing.selector);
        esc.fund(TASK, address(usd), 1e6, AGENT, wallet, dl);
        vm.stopPrank();
    }

    function test_fund_refuses_bad_params() public {
        vm.startPrank(requester);
        vm.expectRevert(ProofPayEscrow.BadParams.selector);
        esc.fund(TASK, address(usd), 0, AGENT, verifier, uint64(block.timestamp + 1));
        vm.expectRevert(ProofPayEscrow.BadParams.selector);
        esc.fund(TASK, address(usd), 1, AGENT, address(0), uint64(block.timestamp + 1));
        vm.expectRevert(ProofPayEscrow.BadParams.selector);
        esc.fund(TASK, address(usd), 1, AGENT, verifier, uint64(block.timestamp));
        vm.stopPrank();
    }

    function test_erc1271_verifier_can_release() public {
        MockSmartVerifier sv = new MockSmartVerifier();
        vm.prank(requester);
        esc.fund(TASK, address(usd), 5e6, AGENT, address(sv), uint64(block.timestamp + 1 days));
        bytes32 d = esc.releaseDigest(ID, RESULT, 70);
        vm.expectRevert(ProofPayEscrow.BadSignature.selector);
        esc.release(ID, RESULT, 70, hex"00");
        sv.approve(d);
        esc.release(ID, RESULT, 70, hex"00");
        assertEq(usd.balanceOf(wallet), 5e6);
    }

    function test_signatures_do_not_replay_across_escrows() public {
        ProofPayEscrow other = new ProofPayEscrow(IIdentityRegistry(address(idr)), IReputationRegistry(address(rep)), 300_000);
        _fund(5e6);
        vm.prank(requester);
        usd.approve(address(other), type(uint256).max);
        vm.prank(requester);
        other.fund(TASK, address(usd), 5e6, AGENT, verifier, uint64(block.timestamp + 1 days));
        bytes memory sig = _sign(verifierPk, esc.releaseDigest(ID, RESULT, 90));
        vm.expectRevert(ProofPayEscrow.BadSignature.selector);
        other.release(ID, RESULT, 90, sig);
    }

    function testFuzz_release_moves_exactly_the_locked_amount(uint96 amount, uint8 score) public {
        amount = uint96(bound(amount, 1, 1_000e6));
        score = uint8(bound(score, 0, 100));
        _fund(amount);
        esc.release(ID, RESULT, score, _sign(verifierPk, esc.releaseDigest(ID, RESULT, score)));
        assertEq(usd.balanceOf(wallet), amount);
        assertEq(usd.balanceOf(requester) + usd.balanceOf(wallet), 1_000e6);
    }
}
