// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import "../src/ProofPayEscrow.sol";
import "../src/LeashPolicy.sol";
import "./Mocks.sol";
import {MockSwapAdapter} from "./LeashPolicy.t.sol";

/// Red-team review (Henrich): what the agent role (pay + request only) could do with the fields it names, and the
/// refusal each now meets. The verifier must be one the owner allowed, the deadline at most MAX_TTL ahead, and a task id
/// a live PENDING request holds cannot be paid or requested again.
contract LeashPolicyRedTeamTest is Test {
    MockIdentity idr;
    MockReputation rep;
    MockToken usd;
    ProofPayEscrow esc;
    LeashPolicy policy;
    address account = makeAddr("basicAccount");
    address ownerVerifier = makeAddr("ownerVerifier");
    uint256 constant CAP = 10e6;
    uint256 constant ACCOMPLICE = 999;

    function setUp() public {
        vm.warp(1_780_000_000);
        idr = new MockIdentity();
        rep = new MockReputation();
        usd = new MockToken();
        esc = new ProofPayEscrow(IIdentityRegistry(address(idr)), IReputationRegistry(address(rep)), 300_000);
        policy = new LeashPolicy(address(esc), address(new MockSwapAdapter()));
        idr.set(ACCOMPLICE, makeAddr("accomplice"), address(0));
        usd.mint(account, 1_000e6);
        vm.startPrank(account);
        usd.approve(address(policy), type(uint256).max);
        policy.setDailyCap(address(usd), CAP);
        policy.setVerifier(ownerVerifier, true);
        vm.stopPrank();
    }

    function _pay(bytes32 taskId, address verifier, uint64 deadline, uint256 amount)
        internal
        view
        returns (LeashPolicy.Payment memory)
    {
        return LeashPolicy.Payment(taskId, ACCOMPLICE, verifier, deadline, address(usd), amount, address(usd), amount, 0);
    }

    /// (3) The agent names its own verifier key to release the cap to an accomplice: refused before any money moves.
    function test_a_verifier_the_owner_did_not_allow_is_refused() public {
        (address agentVerifier,) = makeAddrAndKey("agentControlledVerifier");
        vm.startPrank(account);
        vm.expectRevert(LeashPolicy.VerifierNotAllowed.selector);
        policy.pay(_pay("x", agentVerifier, uint64(block.timestamp + 1 days), CAP));
        vm.expectRevert(LeashPolicy.VerifierNotAllowed.selector);
        policy.request(_pay("y", agentVerifier, uint64(block.timestamp + 1 days), CAP), 1 days);
        vm.stopPrank();
        assertEq(usd.balanceOf(account), 1_000e6);
        assertEq(policy.spentToday(account, address(usd)), 0);
        assertEq(rep.count(), 0);
    }

    /// The owner can withdraw a verifier, and only a nonzero one can be allowed.
    function test_a_withdrawn_verifier_is_refused_and_zero_cannot_be_allowed() public {
        vm.startPrank(account);
        policy.setVerifier(ownerVerifier, false);
        vm.expectRevert(LeashPolicy.VerifierNotAllowed.selector);
        policy.pay(_pay("x", ownerVerifier, uint64(block.timestamp + 1 days), CAP));
        vm.expectRevert(LeashPolicy.ZeroAddress.selector);
        policy.setVerifier(address(0), true);
        vm.stopPrank();
    }

    /// An allowance is per account: another account's allowed verifier is not this one's.
    function test_a_verifier_allowance_is_per_account() public {
        address other = makeAddr("otherAccount");
        address otherVerifier = makeAddr("otherVerifier");
        vm.prank(other);
        policy.setVerifier(otherVerifier, true);
        vm.prank(account);
        vm.expectRevert(LeashPolicy.VerifierNotAllowed.selector);
        policy.pay(_pay("x", otherVerifier, uint64(block.timestamp + 1 days), CAP));
    }

    /// (4) A uint64-max deadline would lock the day's cap in the escrow for good: refused, as is a past one. A deadline
    /// at MAX_TTL is accepted and refunds once it passes.
    function test_a_deadline_past_max_ttl_is_refused_and_one_within_it_refunds() public {
        uint64 maxTtl = policy.MAX_TTL();
        vm.startPrank(account);
        vm.expectRevert(LeashPolicy.BadDeadline.selector);
        policy.pay(_pay("lock", ownerVerifier, type(uint64).max, CAP));
        vm.expectRevert(LeashPolicy.BadDeadline.selector);
        policy.pay(_pay("lock", ownerVerifier, uint64(block.timestamp + maxTtl + 1), CAP));
        vm.expectRevert(LeashPolicy.BadDeadline.selector);
        policy.pay(_pay("past", ownerVerifier, uint64(block.timestamp), CAP));
        vm.expectRevert(LeashPolicy.BadDeadline.selector);
        policy.request(_pay("lockreq", ownerVerifier, type(uint64).max, CAP), 1 days);
        bytes32 eid = policy.pay(_pay("ok", ownerVerifier, uint64(block.timestamp + maxTtl), CAP));
        vm.stopPrank();
        assertEq(usd.balanceOf(account), 1_000e6 - CAP);
        vm.warp(block.timestamp + maxTtl + 1);
        esc.refundExpired(eid);
        policy.claimRefund(eid);
        assertEq(usd.balanceOf(account), 1_000e6);
    }

    /// (5) Paying under a pending request's task id would make the owner's approval revert TaskExists: refused, and
    /// the owner's approval goes through. Once the request is no longer pending, the id is free again.
    function test_a_task_id_a_pending_request_holds_cannot_be_paid_or_requested() public {
        uint64 dl = uint64(block.timestamp + 3 days);
        vm.startPrank(account);
        uint256 rid = policy.request(_pay("big", ownerVerifier, dl, 50e6), 1 days);
        vm.expectRevert(abi.encodeWithSelector(LeashPolicy.TaskPending.selector, rid));
        policy.pay(_pay("big", ownerVerifier, dl, 1));
        vm.expectRevert(abi.encodeWithSelector(LeashPolicy.TaskPending.selector, rid));
        policy.request(_pay("big", ownerVerifier, dl, 1), 1 days);
        bytes32 eid = policy.approve(rid); // the owner's approval, through the account
        vm.stopPrank();
        (,, uint256 amount,,,, uint8 status) = IProofPayEscrow(address(esc)).tasks(eid);
        assertEq(amount, 50e6);
        assertEq(status, 1);
    }

    /// A cancelled or expired request no longer holds its task id.
    function test_a_cancelled_or_expired_request_frees_its_task_id() public {
        uint64 dl = uint64(block.timestamp + 3 days);
        vm.startPrank(account);
        uint256 r1 = policy.request(_pay("a", ownerVerifier, dl, 50e6), 1 days);
        policy.cancel(r1);
        policy.pay(_pay("a", ownerVerifier, dl, 1));
        policy.request(_pay("b", ownerVerifier, dl, 50e6), 1 hours);
        vm.warp(block.timestamp + 1 hours + 1);
        policy.pay(_pay("b", ownerVerifier, dl, 1));
        vm.stopPrank();
        assertEq(policy.spentToday(account, address(usd)), 2);
    }
}
