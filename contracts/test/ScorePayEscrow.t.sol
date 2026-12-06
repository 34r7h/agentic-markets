// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import "../src/ScorePayEscrow.sol";
import "./Mocks.sol";

contract ScorePayEscrowTest is Test {
    MockIdentity idr;
    MockReputation rep;
    MockToken usd;
    ScorePayEscrow esc;
    address buyer = address(0xB0B);
    address seller = address(0x5E11);
    uint256 verifierPk = 0xA11CE;
    address verifier;
    uint256 constant AGENT = 7;

    function setUp() public {
        idr = new MockIdentity();
        rep = new MockReputation();
        usd = new MockToken();
        esc = new ScorePayEscrow(IIdentityRegistry(address(idr)), IReputationRegistry(address(rep)), 300_000);
        verifier = vm.addr(verifierPk);
        idr.set(AGENT, seller, address(0));
        usd.mint(buyer, 10_000_000);
        vm.prank(buyer);
        usd.approve(address(esc), type(uint256).max);
    }

    function _fund(bytes32 task, uint256 amount) internal returns (bytes32 id) {
        vm.prank(buyer);
        id = esc.fund(task, address(usd), amount, AGENT, verifier, uint64(block.timestamp + 1 hours));
    }

    function _sig(bytes32 id, bytes32 result, uint8 score) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(verifierPk, esc.releaseDigest(id, result, score));
        return abi.encodePacked(r, s, v);
    }

    function _release(bytes32 id, uint8 score) internal {
        esc.release{gas: 2_000_000}(id, keccak256("r"), score, _sig(id, keccak256("r"), score));
    }

    function test_full_score_pays_the_seller_everything() public {
        bytes32 id = _fund("a", 1_000_000);
        _release(id, 100);
        assertEq(usd.balanceOf(seller), 1_000_000);
        assertEq(usd.balanceOf(buyer), 9_000_000);
        assertEq(usd.balanceOf(address(esc)), 0);
        assertEq(rep.count(), 1);
    }

    function test_score_splits_the_pay_and_refunds_the_buyer() public {
        bytes32 id = _fund("b", 1_000_000);
        _release(id, 42);
        assertEq(usd.balanceOf(seller), 420_000);
        assertEq(usd.balanceOf(buyer), 9_580_000);
        assertEq(usd.balanceOf(address(esc)), 0);
    }

    function test_zero_score_refunds_all_and_still_records_the_zero() public {
        bytes32 id = _fund("c", 1_000_000);
        _release(id, 0);
        assertEq(usd.balanceOf(seller), 0);
        assertEq(usd.balanceOf(buyer), 10_000_000);
        assertEq(rep.count(), 1);
        (,,,,,, ScorePayEscrow.Status st) = esc.tasks(id);
        assertEq(uint8(st), uint8(ScorePayEscrow.Status.Released));
    }

    function test_rounding_never_overpays() public {
        bytes32 id = _fund("d", 999);
        _release(id, 33);
        assertEq(usd.balanceOf(seller), 329);
        assertEq(usd.balanceOf(buyer) + usd.balanceOf(seller), 10_000_000);
    }

    function test_a_score_the_verifier_did_not_sign_is_refused() public {
        bytes32 id = _fund("e", 1_000_000);
        bytes memory sig = _sig(id, keccak256("r"), 20);
        vm.expectRevert(ScorePayEscrow.BadSignature.selector);
        esc.release{gas: 2_000_000}(id, keccak256("r"), 100, sig);
    }

    function test_released_once() public {
        bytes32 id = _fund("f", 1_000_000);
        _release(id, 50);
        bytes memory sig = _sig(id, keccak256("r"), 50);
        vm.expectRevert(ScorePayEscrow.NotFunded.selector);
        esc.release{gas: 2_000_000}(id, keccak256("r"), 50, sig);
    }

    function testFuzz_paid_plus_refunded_is_the_amount(uint96 amount, uint8 score) public {
        vm.assume(amount > 0 && amount <= 10_000_000);
        score = uint8(bound(score, 0, 100));
        bytes32 id = _fund("z", amount);
        _release(id, score);
        assertEq(usd.balanceOf(seller), (uint256(amount) * score) / 100);
        assertEq(usd.balanceOf(buyer) + usd.balanceOf(seller), 10_000_000);
    }
}
