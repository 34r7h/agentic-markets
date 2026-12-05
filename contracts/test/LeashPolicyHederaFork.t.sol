// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import {htsSetup} from "hedera-forking/contracts/htsSetup.sol";
import "../src/ProofPayEscrow.sol";
import "../src/LeashPolicy.sol";
import "../src/SaucerSwapV2Adapter.sol";

interface IERC20H {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
}

/// Against a Hedera testnet fork (testnet.hashio.io, HTS emulated by hashgraph/hedera-forking): the SaucerSwap V2
/// router 0.0.1414040 and its WHBAR/SAUCE 0.30% pool, the ERC-8004 registries Hedera testnet carries at the same
/// addresses as Sepolia, and a fresh ProofPayEscrow. A governed account holding WHBAR pays an agent in SAUCE.
/// Run: forge test --match-contract LeashPolicyHederaForkTest --ffi   (skip with SKIP_FORK=1)
contract LeashPolicyHederaForkTest is Test {
    address constant ROUTER = 0x0000000000000000000000000000000000159398; // SaucerSwapV2SwapRouter 0.0.1414040
    address constant WHBAR = 0x0000000000000000000000000000000000003aD2; // 0.0.15058, 8 decimals
    address constant SAUCE = 0x0000000000000000000000000000000000120f46; // 0.0.1183558, 6 decimals
    address constant IDENTITY = 0x8004A818BFB912233c491871b3d84c89A494BD9e;
    address constant REPUTATION = 0x8004B663056A597Dffe9eCcC1965A193B7388713;
    uint24 constant FEE = 3000;

    ProofPayEscrow escrow;
    LeashPolicy policy;
    SaucerSwapV2Adapter adapter;
    address account = makeAddr("hederaAccount");
    address verifier = makeAddr("hederaVerifier");

    function setUp() public {
        if (vm.envOr("SKIP_FORK", false)) vm.skip(true);
        vm.createSelectFork("hedera_testnet");
        htsSetup();
        _hip719(WHBAR);
        _hip719(SAUCE);
        escrow = new ProofPayEscrow(IIdentityRegistry(IDENTITY), IReputationRegistry(REPUTATION), 1_200_000);
        adapter = new SaucerSwapV2Adapter(ROUTER);
        policy = new LeashPolicy(address(escrow), address(adapter));
        deal(WHBAR, account, 100e8);
        vm.startPrank(account);
        IERC20H(WHBAR).approve(address(policy), type(uint256).max);
        policy.setDailyCap(WHBAR, 1e8); // 1 WHBAR a day
        policy.setVerifier(verifier, true);
        vm.stopPrank();
    }

    /// Hedera now serves an HTS token's code as an EIP-7702 designator to 0x167 (0xef0100..0167), which the emulator's
    /// 0x167 (hedera-forking v0.1.2) does not decode; put back the HIP-719 facade it does decode, as it etches itself.
    function _hip719(address token) internal {
        string memory t = "0x6080604052348015600f57600080fd5b506000610167905077618dc65efefefefefefefefefefefefefefefefefefefefe600052366000602037600080366018016008845af43d806000803e8160008114605857816000f35b816000fdfea2646970667358221220d8378feed472ba49a0005514ef7087017f707b45fb9bf56bb81bb93ff19a238b64736f6c634300080b0033";
        vm.etch(token, vm.parseBytes(vm.replace(t, "fefefefefefefefefefefefefefefefefefefefe", vm.replace(vm.toLowercase(vm.toString(token)), "0x", ""))));
    }

    function _pay(bytes32 taskId, uint256 maxIn, uint256 sauceOut) internal view returns (LeashPolicy.Payment memory) {
        return LeashPolicy.Payment(taskId, 1, verifier, uint64(block.timestamp + 3 days), WHBAR, maxIn, SAUCE, sauceOut, FEE);
    }

    function test_hedera_fork_whbar_is_swapped_to_sauce_on_saucerswap_and_escrowed() public {
        uint256 maxIn = 0.5e8; // the pool quotes ~0.02 WHBAR per SAUCE
        vm.prank(account);
        bytes32 eid = policy.pay(_pay(keccak256("hedera-hire"), maxIn, 1e6));
        (address requester, address token, uint256 amount,,,, ProofPayEscrow.Status status) = escrow.tasks(eid);
        assertEq(requester, address(policy));
        assertEq(token, SAUCE);
        assertEq(amount, 1e6);
        assertEq(uint8(status), 1); // Funded
        assertEq(IERC20H(SAUCE).balanceOf(address(escrow)), 1e6);
        uint256 spent = policy.spentToday(account, WHBAR);
        uint256 used = 100e8 - IERC20H(WHBAR).balanceOf(account);
        assertGt(used, 0);
        assertLt(used, maxIn); // the unused maxIn came back
        assertEq(spent, used);
        assertEq(IERC20H(WHBAR).balanceOf(address(policy)), 0);
        assertEq(IERC20H(WHBAR).balanceOf(address(adapter)), 0);
        emit log_named_uint("WHBAR (8 dp) swapped for 1 SAUCE", used);
    }

    function test_hedera_fork_over_cap_pay_is_refused_and_a_request_swaps_on_the_owners_approval() public {
        vm.startPrank(account);
        vm.expectRevert(abi.encodeWithSelector(LeashPolicy.CapExceeded.selector, 0, 2e8, 1e8));
        policy.pay(_pay(keccak256("big"), 2e8, 10e6));
        uint256 rid = policy.request(_pay(keccak256("big"), 2e8, 10e6), 1 days);
        bytes32 eid = policy.approve(rid);
        vm.stopPrank();
        (,, uint256 amount,,,, ProofPayEscrow.Status status) = escrow.tasks(eid);
        assertEq(amount, 10e6);
        assertEq(uint8(status), 1);
    }
}
