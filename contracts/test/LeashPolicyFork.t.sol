// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import "../src/LeashPolicy.sol";
import "../src/UniswapV3Adapter.sol";

interface IERC20View {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
}

/// Against a Sepolia fork (rpc.sepolia.ethpandaops.io): the live ProofPayEscrow, Uniswap v3 SwapRouter02 and the
/// WETH/USDC 0.05% pool. A governed account holding WETH pays scout (ERC-8004 agent 11659) in USDC.
/// Run: forge test --match-contract LeashPolicyForkTest   (skip with SKIP_FORK=1)
contract LeashPolicyForkTest is Test {
    address constant ESCROW = 0xd7bCae625aae167C625d2202aDB7D2907903d8DE;
    address constant ROUTER02 = 0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E;
    address constant WETH = 0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14;
    address constant USDC = 0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238; // Circle's Sepolia USDC
    uint256 constant SCOUT = 11659;

    LeashPolicy policy;
    UniswapV3Adapter adapter;
    address account = makeAddr("forkAccount");
    address verifier = makeAddr("forkVerifier");

    function setUp() public {
        if (vm.envOr("SKIP_FORK", false)) vm.skip(true);
        vm.createSelectFork("sepolia");
        adapter = new UniswapV3Adapter(ROUTER02);
        policy = new LeashPolicy(ESCROW, address(adapter));
        deal(WETH, account, 1 ether);
        vm.startPrank(account);
        IERC20View(WETH).approve(address(policy), type(uint256).max);
        policy.setDailyCap(WETH, 0.001 ether);
        policy.setVerifier(verifier, true);
        vm.stopPrank();
    }

    function _pay(bytes32 taskId, uint256 maxIn, uint256 usdcOut) internal view returns (LeashPolicy.Payment memory) {
        return LeashPolicy.Payment(taskId, SCOUT, verifier, uint64(block.timestamp + 3 days), WETH, maxIn, USDC, usdcOut, 500);
    }

    function test_fork_weth_is_swapped_to_usdc_through_uniswap_and_escrowed_for_scout() public {
        uint256 maxIn = 0.0005 ether; // the pool quotes ~0.00002 WETH per USDC
        vm.prank(account);
        bytes32 eid = policy.pay(_pay(keccak256("fork-hire"), maxIn, 2e6));
        (address requester, address token, uint256 amount, uint256 agentId,,, uint8 status) =
            IProofPayEscrow(ESCROW).tasks(eid);
        assertEq(requester, address(policy));
        assertEq(token, USDC);
        assertEq(amount, 2e6);
        assertEq(agentId, SCOUT);
        assertEq(status, 1); // Funded
        uint256 spent = policy.spentToday(account, WETH);
        assertGt(spent, 0);
        assertLt(spent, maxIn);
        assertEq(IERC20View(WETH).balanceOf(account), 1 ether - spent); // the unused maxIn came back
        assertEq(IERC20View(WETH).balanceOf(address(policy)), 0);
        assertEq(IERC20View(WETH).balanceOf(address(adapter)), 0);
        assertEq(IERC20View(USDC).balanceOf(address(policy)), 0);
        emit log_named_uint("WETH spent for 2 USDC", spent);
    }

    function test_fork_an_over_cap_request_swaps_on_the_owners_approval() public {
        vm.startPrank(account);
        vm.expectRevert(abi.encodeWithSelector(LeashPolicy.CapExceeded.selector, 0, 0.002 ether, 0.001 ether));
        policy.pay(_pay(keccak256("big"), 0.002 ether, 50e6));
        uint256 rid = policy.request(_pay(keccak256("big"), 0.002 ether, 50e6), 1 days);
        bytes32 eid = policy.approve(rid);
        vm.stopPrank();
        (,, uint256 amount,,,, uint8 status) = IProofPayEscrow(ESCROW).tasks(eid);
        assertEq(amount, 50e6);
        assertEq(status, 1);
        assertGt(policy.spentToday(account, WETH), 0);
    }
}
