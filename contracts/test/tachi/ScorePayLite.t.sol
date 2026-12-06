// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import "../../src/tachi/ScorePayLite.sol";
import "../../src/tachi/LeashLite.sol";
import "../../src/tachi/LeashTestToken.sol";

contract ScorePayLiteTest is Test {
    uint256 constant MAX_GAS = 1_000_000; // Tachi's per-transaction limit
    uint256 constant PRICE = 1e6; // 1 LEASHTEST

    address owner = makeAddr("owner"); // the buyer: funds from the leash's balance
    address agent = makeAddr("agent"); // the buyer agent's checker, the verifier
    address seller = makeAddr("seller");
    address stranger = makeAddr("stranger");

    LeashLite leash;
    LeashTestToken token;
    ScorePayLite sp;

    function setUp() public {
        leash = new LeashLite(owner, agent);
        token = new LeashTestToken(address(leash), 1_000e6);
        sp = new ScorePayLite(address(token), agent);
        vm.startPrank(owner);
        leash.withdraw(address(token), owner, 100e6); // the buyer takes its budget off the leash
        token.approve(address(sp), type(uint256).max);
        vm.stopPrank();
    }

    function _fund(bytes32 id, uint256 amount) internal {
        vm.prank(owner);
        sp.fund(id, seller, amount, "WETH/USDC 30-minute TWAP, signed");
    }

    function test_score_100_pays_the_seller_in_full() public {
        _fund("j1", PRICE);
        vm.prank(agent);
        sp.release("j1", keccak256("answer"), 100);
        assertEq(token.balanceOf(seller), PRICE);
        assertEq(token.balanceOf(address(sp)), 0);
        assertEq(token.balanceOf(owner), 100e6 - PRICE);
    }

    function test_score_62_splits_the_price() public {
        _fund("j2", PRICE);
        vm.expectEmit(true, true, true, true);
        emit ScorePayLite.Released("j2", owner, seller, 620_000, 380_000, keccak256("stale"), 62);
        vm.prank(agent);
        sp.release("j2", keccak256("stale"), 62);
        assertEq(token.balanceOf(seller), 620_000);
        assertEq(token.balanceOf(owner), 100e6 - 620_000);
    }

    function test_score_0_refunds_the_buyer_in_full() public {
        _fund("j3", PRICE);
        vm.prank(agent);
        sp.release("j3", bytes32(0), 0);
        assertEq(token.balanceOf(seller), 0);
        assertEq(token.balanceOf(owner), 100e6);
    }

    function test_only_the_verifier_releases() public {
        _fund("j4", PRICE);
        vm.prank(seller);
        vm.expectRevert(ScorePayLite.NotVerifier.selector);
        sp.release("j4", bytes32(0), 100);
        vm.prank(owner);
        vm.expectRevert(ScorePayLite.NotVerifier.selector);
        sp.release("j4", bytes32(0), 100);
    }

    function test_a_release_happens_once() public {
        _fund("j5", PRICE);
        vm.startPrank(agent);
        sp.release("j5", bytes32(0), 50);
        vm.expectRevert(ScorePayLite.NotOpen.selector);
        sp.release("j5", bytes32(0), 100);
        vm.expectRevert(ScorePayLite.NotOpen.selector);
        sp.release("never-funded", bytes32(0), 100);
        vm.stopPrank();
    }

    function test_refuses_bad_scores_ids_and_self_dealing() public {
        _fund("j6", PRICE);
        vm.prank(agent);
        vm.expectRevert(ScorePayLite.BadScore.selector);
        sp.release("j6", bytes32(0), 101);

        vm.startPrank(owner);
        vm.expectRevert(ScorePayLite.EscrowExists.selector);
        sp.fund("j6", seller, PRICE, "again");
        vm.expectRevert(ScorePayLite.SelfDealing.selector);
        sp.fund("j7", agent, PRICE, "the checker paying itself");
        vm.expectRevert(ScorePayLite.SelfDealing.selector);
        sp.fund("j8", owner, PRICE, "the buyer paying itself");
        vm.expectRevert(ScorePayLite.ZeroAddress.selector);
        sp.fund("j9", address(0), PRICE, "nobody");
        vm.expectRevert(ScorePayLite.BadAmount.selector);
        sp.fund("j10", seller, 0, "free");
        vm.stopPrank();

        vm.prank(stranger); // no balance, no allowance
        vm.expectRevert();
        sp.fund("j11", seller, PRICE, "unfunded");
    }

    /// paid + refunded == escrowed, for every amount and score, and nothing stays in the escrow
    function testFuzz_conservation(uint96 amount, uint8 score) public {
        amount = uint96(bound(amount, 1, 100e6));
        score = uint8(bound(score, 0, 100));
        uint256 before = token.balanceOf(owner);
        _fund("f", amount);
        vm.recordLogs();
        vm.prank(agent);
        sp.release("f", keccak256("r"), score);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        (uint256 paid, uint256 refunded,,) = abi.decode(logs[logs.length - 1].data, (uint256, uint256, bytes32, uint8));
        assertEq(paid + refunded, amount);
        assertEq(paid, uint256(amount) * score / 100);
        assertEq(token.balanceOf(seller), paid);
        assertEq(token.balanceOf(owner), before - paid);
        assertEq(token.balanceOf(address(sp)), 0);
    }

    function test_every_deploy_and_call_fits_tachi_limits() public {
        assertLt(type(ScorePayLite).creationCode.length, 49_152);
        if (keccak256(bytes(vm.envOr("FOUNDRY_PROFILE", string("default")))) == keccak256("tachi")) {
            // 21,000 + 32,000 + calldata (16/byte) + 200 per deployed byte + slack; immutables write no slot
            uint256 bound_ = 21_000 + 32_000 + 16 * (type(ScorePayLite).creationCode.length + 64)
                + 200 * address(sp).code.length + 50_000;
            assertLt(bound_, MAX_GAS);
        }
        uint256 g = gasleft();
        _fund("g", PRICE);
        assertLt(g - gasleft(), MAX_GAS / 4);
        vm.prank(agent);
        g = gasleft();
        sp.release("g", keccak256("r"), 73);
        assertLt(g - gasleft(), MAX_GAS / 4);
    }
}
