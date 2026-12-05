// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import "../src/ProofPayEscrow.sol";
import "../src/LeashPolicy.sol";
import "../src/LeashAccount.sol";
import "./Mocks.sol";
import {MockSwapAdapter} from "./LeashPolicy.t.sol";

/// The Hedera account: the agent key reaches pay and request only; the cap, approvals, cancels and token allowances
/// are the owner's. The same refusals blox-demo proves for the Bloxchain account on Sepolia.
contract LeashAccountTest is Test {
    MockIdentity idr;
    MockReputation rep;
    MockToken usd;
    MockToken whbar;
    ProofPayEscrow esc;
    MockSwapAdapter swap;
    LeashPolicy policy;
    LeashAccount acct;

    address owner = makeAddr("owner");
    address agent = makeAddr("agent");
    address verifier = makeAddr("verifier");
    uint256 constant PAYEE = 11659;
    uint256 constant CAP = 10e6;

    function setUp() public {
        vm.warp(1_780_000_000);
        idr = new MockIdentity();
        rep = new MockReputation();
        usd = new MockToken();
        whbar = new MockToken();
        esc = new ProofPayEscrow(IIdentityRegistry(address(idr)), IReputationRegistry(address(rep)), 300_000);
        swap = new MockSwapAdapter();
        policy = new LeashPolicy(address(esc), address(swap));
        acct = new LeashAccount(policy, owner, agent);
        idr.set(PAYEE, makeAddr("payeeOwner"), makeAddr("payeeWallet"));
        whbar.mint(address(acct), 1_000e6);
        vm.startPrank(owner);
        acct.exec(address(whbar), 0, abi.encodeCall(MockToken.approve, (address(policy), type(uint256).max)));
        acct.exec(address(policy), 0, abi.encodeCall(LeashPolicy.setDailyCap, (address(whbar), CAP)));
        acct.exec(address(policy), 0, abi.encodeCall(LeashPolicy.setVerifier, (verifier, true)));
        vm.stopPrank();
    }

    function _p(bytes32 id, uint256 maxIn, uint256 out) internal view returns (LeashPolicy.Payment memory) {
        return LeashPolicy.Payment(id, PAYEE, verifier, uint64(block.timestamp + 3 days), address(whbar), maxIn, address(usd), out, 3000);
    }

    function test_the_agent_pays_under_the_cap_as_the_account() public {
        vm.prank(agent);
        bytes32 eid = acct.pay(_p("a", 4e6, 2e6));
        (address requester,, uint256 amount,,,, ProofPayEscrow.Status st) = esc.tasks(eid);
        assertEq(requester, address(policy));
        assertEq(amount, 2e6);
        assertEq(uint8(st), 1);
        assertEq(policy.spentToday(address(acct), address(whbar)), 4e6);
        assertEq(policy.accountOf(eid), address(acct));
    }

    function test_the_agent_is_refused_over_the_cap_and_its_request_waits_for_the_owner() public {
        vm.startPrank(agent);
        vm.expectRevert(abi.encodeWithSelector(LeashPolicy.CapExceeded.selector, 0, 20e6, CAP));
        acct.pay(_p("big", 20e6, 10e6));
        uint256 rid = acct.request(_p("big", 20e6, 10e6), 1 days);
        // the agent cannot approve its own request: not through the account, not by calling the policy itself
        vm.expectRevert(LeashAccount.NotOwner.selector);
        acct.exec(address(policy), 0, abi.encodeCall(LeashPolicy.approve, (rid)));
        vm.expectRevert(LeashPolicy.NotPending.selector);
        policy.approve(rid);
        vm.stopPrank();
        (, uint8 status,,) = policy.requestOf(rid);
        assertEq(status, policy.PENDING());
        assertEq(policy.spentToday(address(acct), address(whbar)), 0);

        vm.prank(owner);
        bytes memory ret = acct.exec(address(policy), 0, abi.encodeCall(LeashPolicy.approve, (rid)));
        (, status,,) = policy.requestOf(rid);
        assertEq(status, policy.APPROVED());
        (,, uint256 amount,,,, ProofPayEscrow.Status st) = esc.tasks(abi.decode(ret, (bytes32)));
        assertEq(amount, 10e6);
        assertEq(uint8(st), 1);
    }

    function test_the_agent_cannot_raise_its_cap_or_take_an_allowance_or_cancel() public {
        vm.prank(agent);
        uint256 rid = acct.request(_p("r", 20e6, 10e6), 1 days);
        vm.startPrank(agent);
        vm.expectRevert(LeashAccount.NotOwner.selector);
        acct.exec(address(policy), 0, abi.encodeCall(LeashPolicy.setDailyCap, (address(whbar), 1e30)));
        vm.expectRevert(LeashAccount.NotOwner.selector);
        acct.exec(address(whbar), 0, abi.encodeCall(MockToken.approve, (agent, type(uint256).max)));
        vm.expectRevert(LeashAccount.NotOwner.selector);
        acct.exec(address(policy), 0, abi.encodeCall(LeashPolicy.cancel, (rid)));
        vm.expectRevert(LeashAccount.NotOwner.selector);
        acct.setAgent(makeAddr("agent2"));
        policy.setDailyCap(address(whbar), 1e30); // sets the agent key's own cap, not the account's
        vm.stopPrank();
        assertEq(policy.dailyCap(address(acct), address(whbar)), CAP);
        assertEq(whbar.allowance(address(acct), agent), 0);
        (, uint8 status,,) = policy.requestOf(rid);
        assertEq(status, policy.PENDING());
        assertEq(acct.agent(), agent);
    }

    function test_strangers_and_a_revoked_agent_cannot_pay() public {
        vm.prank(makeAddr("stranger"));
        vm.expectRevert(LeashAccount.NotAgent.selector);
        acct.pay(_p("s", 1e6, 5e5));
        vm.prank(owner);
        acct.setAgent(address(0));
        vm.prank(agent);
        vm.expectRevert(LeashAccount.NotAgent.selector);
        acct.pay(_p("s", 1e6, 5e5));
        vm.prank(agent);
        vm.expectRevert(LeashAccount.NotAgent.selector);
        acct.request(_p("s", 1e6, 5e5), 1 days);
    }

    function test_the_owner_cancels_and_a_failing_exec_reverts_with_its_reason() public {
        vm.prank(agent);
        uint256 rid = acct.request(_p("c", 20e6, 10e6), 1 days);
        vm.startPrank(owner);
        acct.exec(address(policy), 0, abi.encodeCall(LeashPolicy.cancel, (rid)));
        vm.expectRevert(abi.encodeWithSelector(LeashAccount.CallFailed.selector, abi.encodeWithSelector(LeashPolicy.NotPending.selector)));
        acct.exec(address(policy), 0, abi.encodeCall(LeashPolicy.approve, (rid)));
        vm.stopPrank();
        (, uint8 status,,) = policy.requestOf(rid);
        assertEq(status, policy.CANCELLED());
    }
}
