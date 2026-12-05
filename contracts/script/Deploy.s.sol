// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Script.sol";
import "../src/ProofPayEscrow.sol";

/// Deploys ProofPayEscrow against the canonical ERC-8004 registries of the chain it runs on.
///   Celo mainnet:  forge script script/Deploy.s.sol --rpc-url celo --broadcast --ledger   (or --interactive / --account)
///   Celo Sepolia:  forge script script/Deploy.s.sol --rpc-url celo_sepolia --broadcast --account <keystore>
///   Eth Sepolia:   forge script script/Deploy.s.sol --rpc-url sepolia --broadcast --account <keystore>   (ENS agent names)
contract Deploy is Script {
    function registries() public view returns (address identity, address reputation) {
        if (block.chainid == 42220) return (0x8004A169FB4a3325136EB29fA0ceB6D2e539a432, 0x8004BAa17C55a88189AE136b182e5fdA19dE9b63);
        if (block.chainid == 11142220) return (0x8004A818BFB912233c491871b3d84c89A494BD9e, 0x8004B663056A597Dffe9eCcC1965A193B7388713);
        if (block.chainid == 11155111) return (0x8004A818BFB912233c491871b3d84c89A494BD9e, 0x8004B663056A597Dffe9eCcC1965A193B7388713);
        revert("unsupported chain");
    }

    /// Gas reserved for giveFeedback: a cold call (new client, new agent) measured per chain with eth_estimateGas at
    /// latest on 2026-12-05, about 1.4-1.5x margin. Re-measure before deploying after a registry upgrade or a fork.
    function feedbackGas() public view returns (uint256) {
        if (block.chainid == 11155111) return 1_200_000; // Ethereum Sepolia: 837,602
        return 300_000; // Celo mainnet and Celo Sepolia: 196,468
    }

    function run() external returns (ProofPayEscrow esc) {
        (address identity, address reputation) = registries();
        require(identity.code.length > 0 && reputation.code.length > 0, "registries not deployed here");
        vm.startBroadcast();
        esc = new ProofPayEscrow(IIdentityRegistry(identity), IReputationRegistry(reputation), feedbackGas());
        vm.stopBroadcast();
        console.log("ProofPayEscrow", address(esc));
        console.log("chain", block.chainid);
    }
}
