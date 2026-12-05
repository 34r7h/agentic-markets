// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ISwapAdapter} from "./ISwapAdapter.sol";

/// @notice SaucerSwap V2 SwapRouter (a Uniswap v3 SwapRouter fork; its params struct carries a deadline).
///         Hedera testnet: 0.0.1414040 = 0x0000000000000000000000000000000000159398; mainnet: 0.0.3949434.
interface ISaucerSwapV2Router {
    struct ExactOutputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 deadline;
        uint256 amountOut;
        uint256 amountInMaximum;
        uint160 sqrtPriceLimitX96;
    }

    function exactOutputSingle(ExactOutputSingleParams calldata params) external payable returns (uint256 amountIn);
}

/// @notice HIP-719: an HTS token's own facade lets the calling contract associate itself.
interface IHRC719 {
    function associate() external returns (uint256 responseCode);
}

/// @title SaucerSwapV2Adapter
/// @notice LeashPolicy's swap on Hedera: SaucerSwap V2 exactOutputSingle, with the unused input returned to the caller.
///         Holds tokens only inside one swapExactOut. An HTS token reaches a contract only once the contract is
///         associated with it, so the adapter associates itself with tokenIn (HIP-719) the first time it sees it.
contract SaucerSwapV2Adapter is ISwapAdapter {
    ISaucerSwapV2Router public immutable router;

    error TransferFailed();
    error ZeroAddress();

    constructor(address router_) {
        if (router_ == address(0)) revert ZeroAddress();
        router = ISaucerSwapV2Router(router_);
    }

    function swapExactOut(address tokenIn, address tokenOut, uint24 fee, uint256 amountOut, uint256 maxIn, address recipient)
        external
        returns (uint256 amountIn)
    {
        _associate(tokenIn);
        _call(tokenIn, abi.encodeWithSelector(0x23b872dd, msg.sender, address(this), maxIn));
        _call(tokenIn, abi.encodeWithSelector(0x095ea7b3, address(router), maxIn));
        amountIn = router.exactOutputSingle(
            ISaucerSwapV2Router.ExactOutputSingleParams(
                tokenIn, tokenOut, fee, recipient, block.timestamp, amountOut, maxIn, 0
            )
        );
        _call(tokenIn, abi.encodeWithSelector(0x095ea7b3, address(router), 0));
        if (maxIn > amountIn) _call(tokenIn, abi.encodeWithSelector(0xa9059cbb, msg.sender, maxIn - amountIn));
    }

    /// Best effort: on Hedera HIP-719 associate() answers SUCCESS (22) the first time and an error code once the
    /// adapter is associated; neither outcome stops the swap. An unassociated adapter cannot receive tokenIn, so
    /// the transferFrom that follows fails with TransferFailed if the association did not take.
    function _associate(address token) private {
        (bool ok,) = token.call(abi.encodeWithSelector(IHRC719.associate.selector));
        ok;
    }

    function _call(address token, bytes memory data) private {
        (bool ok, bytes memory ret) = token.call(data);
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool))) || token.code.length == 0) revert TransferFailed();
    }
}
