// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import "../../src/tachi/LeashLite.sol";
import "../../src/tachi/LeashTestToken.sol";

contract LeashLiteTest is Test {
    uint256 constant MAX_GAS = 1_000_000; // Tachi's per-transaction limit
    uint256 constant CAP = 100e6;
    uint8 constant PENDING = 1; // LeashPolicy's status codes
    uint8 constant APPROVED = 2;
    uint8 constant CANCELLED = 3;
    uint8 constant EXPIRED = 4;

    address owner = makeAddr("owner");
    address agent = makeAddr("agent");
    address payee = makeAddr("payee");
    address stranger = makeAddr("stranger");

    LeashLite leash;
    LeashTestToken token;

    function setUp() public {
        vm.warp(1_780_000_000); // a fixed UTC time well past genesis
        leash = new LeashLite(owner, agent);
        token = new LeashTestToken(address(leash), 1_000e6);
        vm.prank(owner);
        leash.setDailyCap(address(token), CAP);
    }

    // ------------------------------------------------------------------ cap

    function test_agent_pays_under_the_cap() public {
        vm.prank(agent);
        leash.pay(address(token), payee, 60e6, "t1");
        assertEq(token.balanceOf(payee), 60e6);
        assertEq(leash.spentToday(address(token)), 60e6);
        assertEq(leash.remainingToday(address(token)), 40e6);

        vm.prank(agent);
        leash.pay(address(token), payee, 40e6, "t2"); // exactly to the cap
        assertEq(token.balanceOf(payee), 100e6);
        assertEq(leash.remainingToday(address(token)), 0);
    }

    function test_over_cap_pay_is_refused_and_nothing_moves() public {
        vm.prank(agent);
        leash.pay(address(token), payee, 70e6, "t1");

        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(LeashLite.CapExceeded.selector, 70e6, 31e6, CAP));
        leash.pay(address(token), payee, 31e6, "t2");

        vm.warp(block.timestamp + 1 days); // a fresh day still refuses one pay above the cap
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(LeashLite.CapExceeded.selector, 0, 101e6, CAP));
        leash.pay(address(token), payee, 101e6, "t3");

        assertEq(token.balanceOf(payee), 70e6);
    }

    function test_unset_cap_refuses_every_pay() public {
        LeashTestToken other = new LeashTestToken(address(leash), 5e6);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(LeashLite.CapExceeded.selector, 0, 1, 0));
        leash.pay(address(other), payee, 1, "t");
    }

    function test_cap_resets_at_the_utc_day_boundary() public {
        uint256 dayEnd = (block.timestamp / 1 days + 1) * 1 days;
        vm.warp(dayEnd - 1);
        vm.prank(agent);
        leash.pay(address(token), payee, CAP, "t1");
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(LeashLite.CapExceeded.selector, CAP, 1, CAP));
        leash.pay(address(token), payee, 1, "t2");

        vm.warp(dayEnd); // 00:00:00 UTC: a new day, a fresh cap
        assertEq(leash.spentToday(address(token)), 0);
        vm.prank(agent);
        leash.pay(address(token), payee, CAP, "t3");
        assertEq(token.balanceOf(payee), 2 * CAP);
    }

    function test_bad_payments_are_refused() public {
        vm.startPrank(agent);
        vm.expectRevert(LeashLite.BadPayment.selector);
        leash.pay(address(token), payee, 0, "t");
        vm.expectRevert(LeashLite.ZeroAddress.selector);
        leash.pay(address(token), address(0), 1, "t");
        vm.expectRevert(LeashLite.BadTtl.selector);
        leash.request(address(token), payee, 1, "t", 0);
        vm.expectRevert(LeashLite.BadTtl.selector);
        leash.request(address(token), payee, 1, "t", 30 days + 1);
        vm.stopPrank();
    }

    // ------------------------------------------------------------------ pending, approve, cancel, expiry

    function test_over_cap_request_goes_pending_and_the_owner_approves_it() public {
        vm.prank(agent);
        uint256 id = leash.request(address(token), payee, 250e6, "big", 1 days);
        assertEq(id, 1);
        (address tk, address to, uint256 amount, bytes32 taskId, uint8 status, uint64 expiresAt) = leash.requestOf(id);
        assertEq(tk, address(token));
        assertEq(to, payee);
        assertEq(amount, 250e6);
        assertEq(taskId, bytes32("big"));
        assertEq(status, PENDING);
        assertEq(expiresAt, block.timestamp + 1 days);
        assertEq(token.balanceOf(payee), 0); // nothing moved while pending

        vm.prank(owner);
        leash.approve(id);
        (,,,, status,) = leash.requestOf(id);
        assertEq(status, APPROVED);
        assertEq(token.balanceOf(payee), 250e6);
        assertEq(leash.spentToday(address(token)), 250e6); // counted, past the cap by consent
        assertEq(leash.remainingToday(address(token)), 0);

        vm.prank(owner);
        vm.expectRevert(LeashLite.NotPending.selector);
        leash.approve(id); // once only
    }

    function test_owner_cancels_a_request_and_nothing_moves() public {
        vm.prank(agent);
        uint256 id = leash.request(address(token), payee, 250e6, "big", 1 days);
        vm.prank(owner);
        leash.cancel(id);
        (,,,, uint8 status,) = leash.requestOf(id);
        assertEq(status, CANCELLED);
        vm.prank(owner);
        vm.expectRevert(LeashLite.NotPending.selector);
        leash.approve(id);
        assertEq(token.balanceOf(payee), 0);
    }

    function test_an_expired_request_reads_expired_and_cannot_be_approved() public {
        vm.prank(agent);
        uint256 id = leash.request(address(token), payee, 250e6, "big", 1 hours);
        vm.warp(block.timestamp + 1 hours + 1);
        (,,,, uint8 status,) = leash.requestOf(id);
        assertEq(status, EXPIRED);
        vm.prank(owner);
        vm.expectRevert(LeashLite.Expired.selector);
        leash.approve(id);
        vm.prank(owner);
        leash.cancel(id); // the owner may still clear it
        assertEq(token.balanceOf(payee), 0);
    }

    function test_unknown_request_is_not_pending() public {
        vm.prank(owner);
        vm.expectRevert(LeashLite.NotPending.selector);
        leash.approve(42);
    }

    // ------------------------------------------------------------------ roles: the agent stays on the leash

    function test_agent_cannot_raise_its_cap() public {
        vm.prank(agent);
        vm.expectRevert(LeashLite.NotOwner.selector);
        leash.setDailyCap(address(token), type(uint256).max);
        assertEq(leash.dailyCap(address(token)), CAP);
    }

    function test_agent_cannot_approve_or_cancel_its_own_request() public {
        vm.startPrank(agent);
        uint256 id = leash.request(address(token), payee, 250e6, "big", 1 days);
        vm.expectRevert(LeashLite.NotOwner.selector);
        leash.approve(id);
        vm.expectRevert(LeashLite.NotOwner.selector);
        leash.cancel(id);
        vm.stopPrank();
        (,,,, uint8 status,) = leash.requestOf(id);
        assertEq(status, PENDING);
        assertEq(token.balanceOf(payee), 0);
    }

    function test_agent_cannot_withdraw_or_replace_itself() public {
        vm.startPrank(agent);
        vm.expectRevert(LeashLite.NotOwner.selector);
        leash.withdraw(address(token), agent, 1);
        vm.expectRevert(LeashLite.NotOwner.selector);
        leash.setAgent(stranger);
        vm.stopPrank();
        assertEq(leash.agent(), agent);
    }

    function test_only_the_agent_pays_or_requests() public {
        vm.startPrank(stranger);
        vm.expectRevert(LeashLite.NotAgent.selector);
        leash.pay(address(token), payee, 1, "t");
        vm.expectRevert(LeashLite.NotAgent.selector);
        leash.request(address(token), payee, 1, "t", 1 days);
        vm.stopPrank();
        vm.prank(owner); // the owner is not the agent either
        vm.expectRevert(LeashLite.NotAgent.selector);
        leash.pay(address(token), payee, 1, "t");
    }

    function test_owner_revokes_the_agent() public {
        vm.prank(owner);
        leash.setAgent(address(0));
        vm.prank(agent);
        vm.expectRevert(LeashLite.NotAgent.selector);
        leash.pay(address(token), payee, 1, "t");
        vm.prank(address(0));
        vm.expectRevert(LeashLite.NotAgent.selector);
        leash.pay(address(token), payee, 1, "t");
    }

    function test_owner_withdraws() public {
        vm.prank(owner);
        leash.withdraw(address(token), owner, 10e6);
        assertEq(token.balanceOf(owner), 10e6);
    }

    function test_owner_and_agent_must_differ() public {
        vm.expectRevert(LeashLite.OwnerIsAgent.selector);
        new LeashLite(owner, owner);
        vm.expectRevert(LeashLite.ZeroAddress.selector);
        new LeashLite(address(0), agent);
        vm.prank(owner);
        vm.expectRevert(LeashLite.OwnerIsAgent.selector);
        leash.setAgent(owner);
    }

    // ------------------------------------------------------------------ fuzz: the day's spend never passes the cap

    function testFuzz_pays_never_exceed_the_cap(uint64[6] memory amounts) public {
        uint256 paid;
        for (uint256 i; i < amounts.length; i++) {
            uint256 a = bound(amounts[i], 1, 60e6);
            vm.prank(agent);
            try leash.pay(address(token), payee, a, "f") {
                paid += a;
            } catch (bytes memory err) {
                assertEq(bytes4(err), LeashLite.CapExceeded.selector);
                assertGt(paid + a, CAP);
            }
        }
        assertLe(paid, CAP);
        assertEq(token.balanceOf(payee), paid);
    }

    // ------------------------------------------------------------------ Tachi's gas and code-size limits

    function test_every_deploy_and_call_fits_tachi_limits() public {
        assertLt(type(LeashLite).creationCode.length, 49_152);
        assertLt(type(LeashTestToken).creationCode.length, 49_152);

        LeashLite l = new LeashLite(owner, agent);
        LeashTestToken t = new LeashTestToken(address(l), 1_000e6);
        // A creation tx pays at most 21,000 + 32,000 + calldata (16/byte, an upper bound) + 200 per deployed byte;
        // the constructors write at most 3 fresh slots (3 x 22,100). In-test gasleft() does not meter CREATE's
        // code deposit, so bound it from the sizes; `cast estimate --create` on a Cancun node measured
        // 746,966 (LeashLite) and 342,745 (LeashTestToken), and the dry run simulates both on Tachi itself.
        // The bound holds for the build that is deployed, the `tachi` profile (via_ir, 1 optimizer run); the
        // default profile compiles these sources with 200 runs and no IR, a larger build nobody deploys to Tachi.
        if (keccak256(bytes(vm.envOr("FOUNDRY_PROFILE", string("default")))) == keccak256("tachi")) {
            assertLt(_creationBound(type(LeashLite).creationCode.length, address(l).code.length), MAX_GAS);
            assertLt(_creationBound(type(LeashTestToken).creationCode.length, address(t).code.length), MAX_GAS);
        }
        uint256 g;

        vm.startPrank(owner);
        g = gasleft();
        l.setDailyCap(address(t), CAP);
        assertLt(g - gasleft(), MAX_GAS / 4);
        vm.stopPrank();

        vm.startPrank(agent);
        g = gasleft();
        l.pay(address(t), payee, 1e6, "g");
        assertLt(g - gasleft(), MAX_GAS / 4);
        g = gasleft();
        uint256 id = l.request(address(t), payee, 500e6, "g", 1 days);
        assertLt(g - gasleft(), MAX_GAS / 4);
        vm.stopPrank();

        vm.prank(owner);
        g = gasleft();
        l.approve(id);
        assertLt(g - gasleft(), MAX_GAS / 4);
    }

    function _creationBound(uint256 initLen, uint256 runtimeLen) private pure returns (uint256) {
        return 21_000 + 32_000 + 16 * (initLen + 64) + 200 * runtimeLen + 3 * 22_100 + 50_000;
    }
}
