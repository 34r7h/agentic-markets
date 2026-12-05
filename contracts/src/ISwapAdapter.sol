// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice One exact-output swap, per chain: Uniswap v3 SwapRouter02 on Sepolia, SaucerSwap V2 on Hedera.
///         The adapter pulls `maxIn` of `tokenIn` from msg.sender (which approved it), delivers exactly `amountOut` of
///         `tokenOut` to `recipient`, returns the unused tokenIn to msg.sender, and returns what the swap took.
interface ISwapAdapter {
    function swapExactOut(
        address tokenIn,
        address tokenOut,
        uint24 fee,
        uint256 amountOut,
        uint256 maxIn,
        address recipient
    ) external returns (uint256 amountIn);
}
