// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import "../src/ProofPayEscrow.sol";
import "../src/LeashPolicy.sol";
import "./Mocks.sol";

/// A swap venue that charges `inPerOut / 1e6` of tokenIn per unit of tokenOut, mints tokenOut, and returns the rest.
contract MockSwapAdapter is ISwapAdapter {
    uint256 public inPerOut = 2e6; // 2 tokenIn per tokenOut

    function setRate(uint256 r) external { inPerOut = r; }

    function swapExactOut(address tokenIn, address tokenOut, uint24, uint256 amountOut, uint256 maxIn, address recipient)
        external
        returns (uint256 amountIn)
    {
        amountIn = amountOut * inPerOut / 1e6;
        require(amountIn <= maxIn, "STF: too much requested");
        MockToken(tokenIn).transferFrom(msg.sender, address(this), amountIn);
        MockToken(tokenOut).mint(recipient, amountOut);
    }
}

contract LeashPolicyTest is Test {
    MockIdentity idr;
    MockReputation rep;
    MockToken usd; // the payee's preference
    MockToken weth; // what the account holds
    ProofPayEscrow esc;
    MockSwapAdapter swap;
    LeashPolicy policy;

    address account = makeAddr("basicAccount");
    address other = makeAddr("otherAccount");
    address verifier = makeAddr("verifier");
    uint256 constant AGENT = 11659;
    uint256 constant CAP = 10e6;

    function setUp() public {
        vm.warp(1_780_000_000);
        idr = new MockIdentity();
        rep = new MockReputation();
        usd = new MockToken();
        weth = new MockToken();
        esc = new ProofPayEscrow(IIdentityRegistry(address(idr)), IReputationRegistry(address(rep)), 300_000);
        swap = new MockSwapAdapter();
        policy = new LeashPolicy(address(esc), address(swap));
        idr.set(AGENT, makeAddr("scoutOwner"), makeAddr("scoutWallet"));
        for (uint256 i; i < 2; i++) {
            address a = i == 0 ? account : other;
            usd.mint(a, 1_000e6);
            weth.mint(a, 1_000e6);
            vm.startPrank(a);
            usd.approve(address(policy), type(uint256).max);
            weth.approve(address(policy), type(uint256).max);
            policy.setDailyCap(address(usd), CAP);
            policy.setDailyCap(address(weth), CAP);
            policy.setVerifier(verifier, true);
            vm.stopPrank();
        }
    }

    function _p(bytes32 taskId, address tokenIn, uint256 maxIn, address tokenOut, uint256 amountOut)
        internal
        view
        returns (LeashPolicy.Payment memory)
    {
        return LeashPolicy.Payment(taskId, AGENT, verifier, uint64(block.timestamp + 3 days), tokenIn, maxIn, tokenOut, amountOut, 500);
    }

    function _same(string memory t, uint256 amount) internal view returns (LeashPolicy.Payment memory) {
        return _p(keccak256(bytes(t)), address(usd), amount, address(usd), amount);
    }

    function _status(bytes32 escrowId) internal view returns (uint8 s, address token, uint256 amount, address requester) {
        ProofPayEscrow.Status st;
        (requester, token, amount,,,, st) = esc.tasks(escrowId);
        s = uint8(st);
    }

    // ------------------------------------------------------------------ pay and the cap

    function test_a_payment_under_the_cap_funds_the_escrow_and_counts_toward_the_day() public {
        vm.expectEmit(true, false, true, true);
        emit LeashPolicy.Paid(account, bytes32(0), AGENT, 4e6);
        vm.prank(account);
        bytes32 id = policy.pay(_same("t1", 4e6));
        (uint8 s, address token, uint256 amount, address requester) = _status(id);
        assertEq(s, 1);
        assertEq(token, address(usd));
        assertEq(amount, 4e6);
        assertEq(requester, address(policy));
        assertEq(id, policy.escrowIdFor(account, keccak256("t1")));
        assertEq(policy.accountOf(id), account);
        assertEq(policy.spentToday(account, address(usd)), 4e6);
        assertEq(policy.remainingToday(account, address(usd)), 6e6);
        assertEq(usd.balanceOf(account), 996e6);
        assertEq(usd.balanceOf(address(policy)), 0);
    }

    function test_a_payment_past_the_cap_reverts_and_moves_nothing() public {
        vm.startPrank(account);
        policy.pay(_same("t1", 6e6));
        vm.expectRevert(abi.encodeWithSelector(LeashPolicy.CapExceeded.selector, 6e6, 5e6, CAP));
        policy.pay(_same("t2", 5e6));
        vm.stopPrank();
        assertEq(policy.spentToday(account, address(usd)), 6e6);
        assertEq(usd.balanceOf(account), 994e6);
    }

    function test_a_zero_cap_allows_nothing_and_a_cap_is_per_account() public {
        vm.prank(account);
        policy.setDailyCap(address(usd), 0);
        vm.prank(account);
        vm.expectRevert(abi.encodeWithSelector(LeashPolicy.CapExceeded.selector, 0, 1, 0));
        policy.pay(_same("t1", 1));
        vm.prank(other);
        policy.pay(_same("t1", CAP)); // the other account's cap is its own
        assertEq(policy.spentToday(other, address(usd)), CAP);
    }

    function test_the_cap_resets_at_the_utc_day() public {
        vm.prank(account);
        policy.pay(_same("t1", CAP));
        vm.warp((block.timestamp / 1 days + 1) * 1 days); // 00:00 UTC next day
        assertEq(policy.spentToday(account, address(usd)), 0);
        assertEq(policy.remainingToday(account, address(usd)), CAP);
        vm.prank(account);
        policy.pay(_same("t2", CAP));
        assertEq(policy.spentToday(account, address(usd)), CAP);
    }

    function test_a_swap_pays_the_payees_token_charges_what_it_took_and_returns_the_rest() public {
        vm.prank(account);
        bytes32 id = policy.pay(_p("s1", address(weth), 5e6, address(usd), 2e6)); // takes 4e6 weth
        (uint8 s, address token, uint256 amount,) = _status(id);
        assertEq(s, 1);
        assertEq(token, address(usd));
        assertEq(amount, 2e6);
        assertEq(weth.balanceOf(account), 996e6); // 1e6 of the 5e6 maxIn came back
        assertEq(usd.balanceOf(account), 1_000e6);
        assertEq(policy.spentToday(account, address(weth)), 4e6);
        assertEq(policy.spentToday(account, address(usd)), 0);
        assertEq(weth.balanceOf(address(policy)), 0);
        assertEq(weth.allowance(address(policy), address(swap)), 0);
    }

    function test_the_cap_is_checked_against_max_in_not_the_quote() public {
        vm.prank(account);
        policy.pay(_p("s1", address(weth), 4e6, address(usd), 2e6)); // spent 4e6
        vm.prank(account); // 2e6 out would take 4e6 (fits: 8 <= 10) but maxIn 7e6 does not
        vm.expectRevert(abi.encodeWithSelector(LeashPolicy.CapExceeded.selector, 4e6, 7e6, CAP));
        policy.pay(_p("s2", address(weth), 7e6, address(usd), 2e6));
    }

    function test_a_swap_that_needs_more_than_max_in_reverts_and_moves_nothing() public {
        swap.setRate(5e6);
        vm.prank(account);
        vm.expectRevert(bytes("STF: too much requested"));
        policy.pay(_p("s1", address(weth), 4e6, address(usd), 1e6));
        assertEq(weth.balanceOf(account), 1_000e6);
        assertEq(policy.spentToday(account, address(weth)), 0);
    }

    function test_bad_payments_revert() public {
        vm.startPrank(account);
        vm.expectRevert(LeashPolicy.BadPayment.selector);
        policy.pay(_p("b1", address(usd), 1e6, address(usd), 2e6)); // same token, maxIn < amountOut
        vm.expectRevert(LeashPolicy.BadPayment.selector);
        policy.pay(_p("b2", address(usd), 1e6, address(usd), 0));
        vm.expectRevert(LeashPolicy.BadPayment.selector);
        policy.pay(_p("b3", address(0), 1e6, address(usd), 1e6));
        vm.stopPrank();
        LeashPolicy noSwap = new LeashPolicy(address(esc), address(0));
        vm.prank(account);
        vm.expectRevert(LeashPolicy.BadPayment.selector);
        noSwap.pay(_p("b4", address(weth), 4e6, address(usd), 1e6));
    }

    // ------------------------------------------------------------------ request, approve, cancel, expiry

    function test_a_request_moves_nothing_until_the_owner_approves_it_past_the_cap() public {
        vm.prank(account);
        policy.pay(_same("t0", 8e6)); // 2e6 left today
        vm.expectEmit(true, true, false, true);
        emit LeashPolicy.Requested(account, 1, 50e6, uint64(block.timestamp + 1 days));
        vm.prank(account);
        uint256 rid = policy.request(_same("big", 50e6), 1 days);
        assertEq(rid, 1);
        (LeashPolicy.Payment memory p, uint8 st, uint64 exp, address acct) = policy.requestOf(rid);
        assertEq(st, policy.PENDING());
        assertEq(acct, account);
        assertEq(exp, block.timestamp + 1 days);
        assertEq(p.amountOut, 50e6);
        assertEq(usd.balanceOf(account), 992e6);
        assertEq(policy.spentToday(account, address(usd)), 8e6);
        (uint8 s0,,,) = _status(policy.escrowIdFor(account, keccak256("big")));
        assertEq(s0, 0);

        vm.prank(account);
        bytes32 eid = policy.approve(rid);
        (uint8 s1,, uint256 amt,) = _status(eid);
        assertEq(s1, 1);
        assertEq(amt, 50e6);
        assertEq(usd.balanceOf(account), 942e6);
        assertEq(policy.spentToday(account, address(usd)), 58e6); // it still counts toward the day
        (, st,,) = policy.requestOf(rid);
        assertEq(st, policy.APPROVED());
        uint256[] memory ids = policy.requestIdsOf(account);
        assertEq(ids.length, 1);
        assertEq(ids[0], rid);
    }

    function test_an_approved_request_can_swap() public {
        vm.prank(account);
        uint256 rid = policy.request(_p("big", address(weth), 100e6, address(usd), 40e6), 1 hours);
        vm.prank(account);
        bytes32 eid = policy.approve(rid);
        (uint8 s,, uint256 amt,) = _status(eid);
        assertEq(s, 1);
        assertEq(amt, 40e6);
        assertEq(weth.balanceOf(account), 920e6);
        assertEq(policy.spentToday(account, address(weth)), 80e6);
    }

    function test_a_cancelled_request_moves_nothing_and_cannot_be_approved() public {
        vm.prank(account);
        uint256 rid = policy.request(_same("big", 50e6), 1 days);
        vm.expectEmit(true, false, false, false);
        emit LeashPolicy.Cancelled(rid);
        vm.prank(account);
        policy.cancel(rid);
        (, uint8 st,,) = policy.requestOf(rid);
        assertEq(st, policy.CANCELLED());
        vm.startPrank(account);
        vm.expectRevert(LeashPolicy.NotPending.selector);
        policy.approve(rid);
        vm.expectRevert(LeashPolicy.NotPending.selector);
        policy.cancel(rid);
        vm.stopPrank();
        assertEq(usd.balanceOf(account), 1_000e6);
        assertEq(policy.spentToday(account, address(usd)), 0);
    }

    function test_an_expired_request_cannot_be_approved_but_can_be_cancelled() public {
        vm.prank(account);
        uint256 rid = policy.request(_same("big", 50e6), 1 hours);
        vm.warp(block.timestamp + 1 hours + 1);
        (, uint8 st,,) = policy.requestOf(rid);
        assertEq(st, policy.EXPIRED());
        vm.prank(account);
        vm.expectRevert(LeashPolicy.Expired.selector);
        policy.approve(rid);
        vm.prank(account);
        policy.cancel(rid);
        (, st,,) = policy.requestOf(rid);
        assertEq(st, policy.CANCELLED());
        assertEq(usd.balanceOf(account), 1_000e6);
    }

    function test_approving_an_id_that_is_not_pending_reverts() public {
        vm.prank(account);
        vm.expectRevert(LeashPolicy.NotPending.selector);
        policy.approve(42); // never filed
        vm.prank(account);
        uint256 rid = policy.request(_same("big", 50e6), 1 days);
        vm.prank(account);
        policy.approve(rid);
        vm.prank(account);
        vm.expectRevert(LeashPolicy.NotPending.selector);
        policy.approve(rid); // already approved
    }

    function test_a_request_is_bound_to_the_account_that_filed_it() public {
        vm.prank(account);
        uint256 rid = policy.request(_same("big", 50e6), 1 days);
        vm.startPrank(other);
        vm.expectRevert(LeashPolicy.NotPending.selector);
        policy.approve(rid);
        vm.expectRevert(LeashPolicy.NotPending.selector);
        policy.cancel(rid);
        vm.stopPrank();
        (, uint8 st,,) = policy.requestOf(rid);
        assertEq(st, policy.PENDING());
        assertEq(usd.balanceOf(account), 1_000e6);
        assertEq(usd.balanceOf(other), 1_000e6);
    }

    function test_a_request_needs_a_ttl_within_thirty_days() public {
        vm.startPrank(account);
        vm.expectRevert(LeashPolicy.BadTtl.selector);
        policy.request(_same("x", 1e6), 0);
        vm.expectRevert(LeashPolicy.BadTtl.selector);
        policy.request(_same("x", 1e6), 30 days + 1);
        vm.stopPrank();
    }

    // ------------------------------------------------------------------ refunds

    function test_a_refunded_escrow_goes_back_to_the_account_once() public {
        vm.prank(account);
        bytes32 eid = policy.pay(_same("t1", 3e6));
        vm.expectRevert(LeashPolicy.NotRefunded.selector);
        policy.claimRefund(eid);
        vm.warp(block.timestamp + 3 days + 1);
        esc.refundExpired(eid);
        assertEq(usd.balanceOf(address(policy)), 3e6);
        policy.claimRefund(eid);
        assertEq(usd.balanceOf(account), 1_000e6);
        vm.expectRevert(LeashPolicy.AlreadyForwarded.selector);
        policy.claimRefund(eid);
        vm.expectRevert(LeashPolicy.UnknownEscrow.selector);
        policy.claimRefund(bytes32(uint256(1)));
        assertEq(policy.spentToday(account, address(usd)), 0); // a new day; a refund never restores the cap
    }
}
