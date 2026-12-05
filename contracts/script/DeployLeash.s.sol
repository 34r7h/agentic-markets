// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Script.sol";
import "../src/LeashPolicy.sol";
import "../src/UniswapV3Adapter.sol";

/// Sepolia: UniswapV3Adapter on SwapRouter02, then LeashPolicy on the live ProofPayEscrow.
/// DEPLOYER_KEY is read from the environment (loaded from ~/.config/proofpay-ethglobal/*.key, never printed).
/// ADAPTER, when set, reuses a deployed UniswapV3Adapter and deploys only the policy.
/// forge script script/DeployLeash.s.sol --rpc-url sepolia --broadcast
contract DeployLeash is Script {
    address constant ESCROW = 0xd7bCae625aae167C625d2202aDB7D2907903d8DE;
    address constant ROUTER02 = 0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E;

    function run() external returns (UniswapV3Adapter adapter, LeashPolicy policy) {
        vm.startBroadcast(vm.envUint("DEPLOYER_KEY"));
        address reuse = vm.envOr("ADAPTER", address(0));
        adapter = reuse == address(0) ? new UniswapV3Adapter(ROUTER02) : UniswapV3Adapter(reuse);
        policy = new LeashPolicy(ESCROW, address(adapter));
        vm.stopBroadcast();
        console.log("UniswapV3Adapter", address(adapter));
        console.log("LeashPolicy", address(policy));
    }
}
