// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {LeashPolicy} from "./LeashPolicy.sol";

/// @title LeashAccount
/// @notice The governed account for chains without Bloxchain (Hedera). LeashPolicy takes msg.sender as the account and
///         leaves which of the account's keys may reach which function to the account; on Sepolia a Bloxchain
///         account does that, here this contract does. The agent key reaches exactly two calls, pay and request,
///         each forwarded to the one policy. Everything else (setDailyCap, approve, cancel, claimRefund, token
///         approvals, HIP-719 associations, withdrawals) is the owner's, through exec.
contract LeashAccount {
    LeashPolicy public immutable policy;
    address public immutable owner;
    address public agent;

    event AgentSet(address indexed agent);
    event Executed(address indexed to, uint256 value, bytes4 selector);

    error NotOwner();
    error NotAgent();
    error ZeroAddress();
    error CallFailed(bytes reason);

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier onlyAgent() {
        if (msg.sender != agent) revert NotAgent();
        _;
    }

    constructor(LeashPolicy policy_, address owner_, address agent_) {
        if (address(policy_) == address(0) || owner_ == address(0)) revert ZeroAddress();
        policy = policy_;
        owner = owner_;
        agent = agent_;
        emit AgentSet(agent_);
    }

    /// The agent pays within the day's cap; over it, LeashPolicy reverts CapExceeded.
    function pay(LeashPolicy.Payment calldata p) external onlyAgent returns (bytes32 escrowId) {
        return policy.pay(p);
    }

    /// The agent files a payment for the owner's approval; nothing moves until the owner approves it.
    function request(LeashPolicy.Payment calldata p, uint64 ttl) external onlyAgent returns (uint256 id) {
        return policy.request(p, ttl);
    }

    /// The owner replaces or revokes (address(0)) the agent key.
    function setAgent(address agent_) external onlyOwner {
        agent = agent_;
        emit AgentSet(agent_);
    }

    /// The owner's every other call, made as the account.
    function exec(address to, uint256 value, bytes calldata data) external payable onlyOwner returns (bytes memory ret) {
        bool ok;
        (ok, ret) = to.call{value: value}(data);
        if (!ok) revert CallFailed(ret);
        emit Executed(to, value, bytes4(data.length >= 4 ? data[:4] : bytes("")));
    }

    receive() external payable {}
}
