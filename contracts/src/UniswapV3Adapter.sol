// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ISwapAdapter} from "./ISwapAdapter.sol";

/// @notice Uniswap v3 SwapRouter02 (no deadline in the params struct), e.g. Sepolia 0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E.
interface ISwapRouter02 {
    struct ExactOutputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountOut;
        uint256 amountInMaximum;
        uint160 sqrtPriceLimitX96;
    }

    function exactOutputSingle(ExactOutputSingleParams calldata params) external payable returns (uint256 amountIn);
}

/// @title UniswapV3Adapter
/// @notice LeashPolicy's swap on Uniswap v3 SwapRouter02: exactOutputSingle, with the unused input returned to the caller.
///         Stateless between calls: it holds tokens only inside one swapExactOut.
contract UniswapV3Adapter is ISwapAdapter {
    ISwapRouter02 public immutable router;

    error TransferFailed();
    error ZeroAddress();

    constructor(address router_) {
        if (router_ == address(0)) revert ZeroAddress();
        router = ISwapRouter02(router_);
    }

    function swapExactOut(address tokenIn, address tokenOut, uint24 fee, uint256 amountOut, uint256 maxIn, address recipient)
        external
        returns (uint256 amountIn)
    {
        _call(tokenIn, abi.encodeWithSelector(0x23b872dd, msg.sender, address(this), maxIn));
        _call(tokenIn, abi.encodeWithSelector(0x095ea7b3, address(router), maxIn));
        amountIn = router.exactOutputSingle(
            ISwapRouter02.ExactOutputSingleParams(tokenIn, tokenOut, fee, recipient, amountOut, maxIn, 0)
        );
        _call(tokenIn, abi.encodeWithSelector(0x095ea7b3, address(router), 0));
        if (maxIn > amountIn) _call(tokenIn, abi.encodeWithSelector(0xa9059cbb, msg.sender, maxIn - amountIn));
    }

    function _call(address token, bytes memory data) private {
        (bool ok, bytes memory ret) = token.call(data);
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool))) || token.code.length == 0) revert TransferFailed();
    }
}
