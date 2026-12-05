// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice LeashPolicy's external surface (SPEC 4.1), for callers and guard wiring. Deployed on Sepolia at
///         0x403AEd082472B9619d29D6163632708e9d2849b2 (deployments/sepolia.json).
///         Selectors: pay 0xe59f2ad5, request 0x0135db47 (agent role); setDailyCap 0xda09a331, approve(uint256)
///         0xb759f954, cancel 0x40e58ee5, setVerifier 0xac9b5671 (owner role).
interface ILeashPolicy {
    struct Payment {
        bytes32 taskId;
        uint256 agentId;
        address verifier;
        uint64 deadline;
        address tokenIn;
        uint256 maxIn;
        address tokenOut;
        uint256 amountOut;
        uint24 poolFee;
    }

    event CapSet(address indexed account, address indexed token, uint256 cap);
    event Paid(address indexed account, bytes32 indexed escrowId, uint256 indexed agentId, uint256 spentIn);
    event Requested(address indexed account, uint256 indexed id, uint256 maxIn, uint64 expiresAt);
    event Approved(uint256 indexed id, bytes32 escrowId);
    event Cancelled(uint256 indexed id);
    event RefundForwarded(address indexed account, bytes32 indexed escrowId, uint256 amount);

    function setDailyCap(address token, uint256 cap) external;
    function approve(uint256 id) external returns (bytes32 escrowId);
    function cancel(uint256 id) external;
    function pay(Payment calldata p) external returns (bytes32 escrowId);
    function request(Payment calldata p, uint64 ttl) external returns (uint256 id);
    function claimRefund(bytes32 escrowId) external;

    function dailyCap(address account, address token) external view returns (uint256);
    function spentToday(address account, address token) external view returns (uint256);
    function remainingToday(address account, address token) external view returns (uint256);
    function requestOf(uint256 id) external view returns (Payment memory p, uint8 status, uint64 expiresAt, address account);
    function requestIdsOf(address account) external view returns (uint256[] memory);
    function escrowIdFor(address account, bytes32 taskId) external view returns (bytes32);
}
