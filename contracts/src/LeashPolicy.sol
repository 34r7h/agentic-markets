// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ISwapAdapter} from "./ISwapAdapter.sol";

interface IProofPayEscrow {
    function fund(bytes32 taskId, address token, uint256 amount, uint256 agentId, address verifier, uint64 deadline)
        external
        returns (bytes32 escrowId);

    function tasks(bytes32 escrowId)
        external
        view
        returns (
            address requester,
            address token,
            uint256 amount,
            uint256 agentId,
            address verifier,
            uint64 deadline,
            uint8 status
        );
}

/// @title LeashPolicy
/// @notice The only contract an agent's governed account (Bloxchain BasicAccount) lets the agent role call. It holds no
///         keys and no standing balance: every payment pulls from the calling account and lands in ProofPayEscrow in the
///         same call, with this contract as the escrow's requester and the task id namespaced per account.
///
///         msg.sender is always the account. Which of the account's roles may reach which function is the account's
///         guard, not this contract: the agent role is granted `pay` and `request` only; the owner role `setDailyCap`,
///         `approve` and `cancel`. So an agent spends up to its daily cap on its own, files anything bigger as a pending
///         request, and can never raise its cap or approve its own request.
///
///         The cap is per account and per `tokenIn` (what the account spends), checked against `maxIn` before the swap
///         and charged with what the swap actually took. An approved request bypasses the cap by the owner's consent and
///         still counts toward the day. A day is block.timestamp / 1 days (UTC). A refund does not restore the cap.
///         A request is bound to the account that filed it: only that account can approve or cancel it.
///
///         What the agent may name is bounded by the owner: a payment's verifier must be one the owner role allowed
///         (`setVerifier`), so the agent cannot release escrow to a payee of its choosing with a key it holds; its
///         deadline is at most MAX_TTL ahead, so no payment locks a day's cap in the escrow for good; and a task id a
///         live PENDING request holds cannot be paid or requested again, so the agent cannot make the owner's approval
///         of that request revert.
contract LeashPolicy {
    struct Payment {
        bytes32 taskId;
        uint256 agentId;
        address verifier;
        uint64 deadline;
        address tokenIn; // what the account spends (the cap counts tokenIn)
        uint256 maxIn;
        address tokenOut; // what the payee's ENSIP-31 preference asks for
        uint256 amountOut;
        uint24 poolFee; // tokenIn == tokenOut -> no swap
    }

    struct Request {
        Payment p;
        address account;
        uint64 expiresAt;
        uint8 status;
    }

    uint8 public constant NONE = 0;
    uint8 public constant PENDING = 1;
    uint8 public constant APPROVED = 2;
    uint8 public constant CANCELLED = 3;
    uint8 public constant EXPIRED = 4; // reported by requestOf only: a PENDING request past expiresAt
    uint64 public constant MAX_TTL = 30 days;
    uint8 private constant ESCROW_REFUNDED = 3; // ProofPayEscrow.Status { None, Funded, Released, Refunded }

    IProofPayEscrow public immutable escrow;
    ISwapAdapter public immutable swapAdapter;

    mapping(address account => mapping(address token => uint256)) public dailyCap;
    mapping(address account => mapping(address verifier => bool)) public verifierAllowed;
    mapping(address account => mapping(bytes32 taskId => uint256 id)) public requestForTask;
    mapping(address account => mapping(address token => mapping(uint256 day => uint256))) public spentOn;
    mapping(bytes32 escrowId => address account) public accountOf;
    mapping(bytes32 escrowId => bool) public refundForwarded;
    mapping(uint256 id => Request) private _requests;
    mapping(address account => uint256[]) private _requestIds;
    uint256 public requestCount;
    uint256 private _lock = 1;

    event CapSet(address indexed account, address indexed token, uint256 cap);
    event VerifierSet(address indexed account, address indexed verifier, bool allowed);
    event Paid(address indexed account, bytes32 indexed escrowId, uint256 indexed agentId, uint256 spentIn);
    event Requested(address indexed account, uint256 indexed id, uint256 maxIn, uint64 expiresAt);
    event Approved(uint256 indexed id, bytes32 escrowId);
    event Cancelled(uint256 indexed id);
    event RefundForwarded(address indexed account, bytes32 indexed escrowId, uint256 amount);

    error CapExceeded(uint256 spent, uint256 amount, uint256 cap);
    error NotPending();
    error Expired();
    error BadPayment();
    error BadTtl();
    error BadDeadline();
    error VerifierNotAllowed();
    error TaskPending(uint256 id);
    error SlippageExceeded(uint256 amountIn, uint256 maxIn);
    error SwapShort(uint256 received, uint256 amountOut);
    error UnknownEscrow();
    error NotRefunded();
    error AlreadyForwarded();
    error TransferFailed();
    error ZeroAddress();
    error Reentrant();

    modifier nonReentrant() {
        if (_lock != 1) revert Reentrant();
        _lock = 2;
        _;
        _lock = 1;
    }

    constructor(address escrow_, address swapAdapter_) {
        if (escrow_ == address(0)) revert ZeroAddress();
        escrow = IProofPayEscrow(escrow_);
        swapAdapter = ISwapAdapter(swapAdapter_); // zero on a chain with no swap: same-token payments only
    }

    // ------------------------------------------------------------------ owner role (guard)

    /// @notice Set the calling account's daily cap for `token` (counted in what the account spends).
    function setDailyCap(address token, uint256 cap) external {
        if (token == address(0)) revert ZeroAddress();
        dailyCap[msg.sender][token] = cap;
        emit CapSet(msg.sender, token, cap);
    }

    /// @notice Allow (or disallow) `verifier` as the escrow verifier of the calling account's payments.
    function setVerifier(address verifier, bool allowed) external {
        if (verifier == address(0)) revert ZeroAddress();
        verifierAllowed[msg.sender][verifier] = allowed;
        emit VerifierSet(msg.sender, verifier, allowed);
    }

    /// @notice Execute the calling account's pending request `id`, past the cap by the owner's consent.
    function approve(uint256 id) external nonReentrant returns (bytes32 escrowId) {
        Request storage r = _requests[id];
        if (r.account != msg.sender || r.status != PENDING) revert NotPending();
        if (block.timestamp > r.expiresAt) revert Expired();
        r.status = APPROVED;
        uint256 spentIn;
        (escrowId, spentIn) = _execute(msg.sender, r.p);
        spentOn[msg.sender][r.p.tokenIn][_today()] += spentIn;
        emit Approved(id, escrowId);
    }

    /// @notice Cancel the calling account's pending (or expired) request `id`. Nothing moves.
    function cancel(uint256 id) external {
        Request storage r = _requests[id];
        if (r.account != msg.sender || r.status != PENDING) revert NotPending();
        r.status = CANCELLED;
        emit Cancelled(id);
    }

    // ------------------------------------------------------------------ agent role (guard)

    /// @notice Pay within today's cap: pull up to `maxIn` of `tokenIn`, swap to exactly `amountOut` of `tokenOut` when
    ///         they differ, and lock it in ProofPayEscrow for `agentId`. Unused tokenIn goes back to the account.
    function pay(Payment calldata p) external nonReentrant returns (bytes32 escrowId) {
        _check(p);
        uint256 day = _today();
        uint256 spent = spentOn[msg.sender][p.tokenIn][day];
        uint256 cap = dailyCap[msg.sender][p.tokenIn];
        if (p.maxIn > cap || spent > cap - p.maxIn) revert CapExceeded(spent, p.maxIn, cap);
        uint256 spentIn;
        (escrowId, spentIn) = _execute(msg.sender, p);
        spentOn[msg.sender][p.tokenIn][day] = spent + spentIn;
    }

    /// @notice File a payment for the owner's review. Nothing moves until the owner role approves it within `ttl`.
    function request(Payment calldata p, uint64 ttl) external returns (uint256 id) {
        _check(p);
        if (ttl == 0 || ttl > MAX_TTL) revert BadTtl();
        id = ++requestCount;
        requestForTask[msg.sender][p.taskId] = id;
        uint64 expiresAt = uint64(block.timestamp) + ttl;
        _requests[id] = Request(p, msg.sender, expiresAt, PENDING);
        _requestIds[msg.sender].push(id);
        emit Requested(msg.sender, id, p.maxIn, expiresAt);
    }

    // ------------------------------------------------------------------ anyone

    /// @notice Forward a refunded escrow's amount back to the account that funded it. Anyone may call, once.
    function claimRefund(bytes32 escrowId) external nonReentrant {
        address account = accountOf[escrowId];
        if (account == address(0)) revert UnknownEscrow();
        if (refundForwarded[escrowId]) revert AlreadyForwarded();
        (, address token, uint256 amount,,,, uint8 status) = escrow.tasks(escrowId);
        if (status != ESCROW_REFUNDED) revert NotRefunded();
        refundForwarded[escrowId] = true;
        _transfer(token, account, amount);
        emit RefundForwarded(account, escrowId, amount);
    }

    // ------------------------------------------------------------------ views

    function spentToday(address account, address token) external view returns (uint256) {
        return spentOn[account][token][_today()];
    }

    function remainingToday(address account, address token) external view returns (uint256) {
        uint256 cap = dailyCap[account][token];
        uint256 spent = spentOn[account][token][_today()];
        return spent >= cap ? 0 : cap - spent;
    }

    /// @notice A request, its status (PENDING past expiresAt reads EXPIRED), expiry and the account that filed it.
    function requestOf(uint256 id) external view returns (Payment memory p, uint8 status, uint64 expiresAt, address account) {
        Request storage r = _requests[id];
        status = r.status;
        if (status == PENDING && block.timestamp > r.expiresAt) status = EXPIRED;
        return (r.p, status, r.expiresAt, r.account);
    }

    /// @notice Every request id `account` has filed, oldest first.
    function requestIdsOf(address account) external view returns (uint256[] memory) {
        return _requestIds[account];
    }

    /// @notice The task id the escrow sees for an account's `taskId`.
    function innerTaskId(address account, bytes32 taskId) public pure returns (bytes32) {
        return keccak256(abi.encode(account, taskId));
    }

    /// @notice The escrow id an account's `taskId` maps to (the escrow keys by requester = this contract).
    function escrowIdFor(address account, bytes32 taskId) external view returns (bytes32) {
        return keccak256(abi.encode(address(this), innerTaskId(account, taskId)));
    }

    // ------------------------------------------------------------------ internals

    function _today() private view returns (uint256) {
        return block.timestamp / 1 days;
    }

    /// The agent-named fields of a payment it pays or files, checked against what the calling account's owner set.
    function _check(Payment calldata p) private view {
        if (p.tokenIn == address(0) || p.tokenOut == address(0) || p.amountOut == 0 || p.maxIn == 0) revert BadPayment();
        if (p.tokenIn == p.tokenOut ? p.maxIn < p.amountOut : address(swapAdapter) == address(0)) revert BadPayment();
        if (!verifierAllowed[msg.sender][p.verifier]) revert VerifierNotAllowed();
        if (p.deadline <= block.timestamp || p.deadline > block.timestamp + MAX_TTL) revert BadDeadline();
        uint256 held = requestForTask[msg.sender][p.taskId];
        if (held != 0 && _requests[held].status == PENDING && block.timestamp <= _requests[held].expiresAt) {
            revert TaskPending(held);
        }
    }

    function _execute(address account, Payment memory p) private returns (bytes32 escrowId, uint256 amountIn) {
        if (p.tokenIn == p.tokenOut) {
            amountIn = p.amountOut;
            _transferFrom(p.tokenIn, account, address(this), amountIn);
        } else {
            _transferFrom(p.tokenIn, account, address(this), p.maxIn);
            uint256 before = _balanceOf(p.tokenOut, address(this));
            _approve(p.tokenIn, address(swapAdapter), p.maxIn);
            amountIn = swapAdapter.swapExactOut(p.tokenIn, p.tokenOut, p.poolFee, p.amountOut, p.maxIn, address(this));
            _approve(p.tokenIn, address(swapAdapter), 0);
            if (amountIn > p.maxIn) revert SlippageExceeded(amountIn, p.maxIn);
            uint256 received = _balanceOf(p.tokenOut, address(this)) - before;
            if (received < p.amountOut) revert SwapShort(received, p.amountOut);
            if (p.maxIn > amountIn) _transfer(p.tokenIn, account, p.maxIn - amountIn);
        }
        _approve(p.tokenOut, address(escrow), p.amountOut);
        escrowId = escrow.fund(innerTaskId(account, p.taskId), p.tokenOut, p.amountOut, p.agentId, p.verifier, p.deadline);
        accountOf[escrowId] = account;
        emit Paid(account, escrowId, p.agentId, amountIn);
    }

    // Tolerate ERC-20s that return nothing (USDT-style) as well as those that return bool.
    function _call(address token, bytes memory data) private {
        (bool ok, bytes memory ret) = token.call(data);
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool))) || token.code.length == 0) revert TransferFailed();
    }

    function _transfer(address token, address to, uint256 v) private {
        _call(token, abi.encodeWithSelector(0xa9059cbb, to, v));
    }

    function _transferFrom(address token, address from, address to, uint256 v) private {
        _call(token, abi.encodeWithSelector(0x23b872dd, from, to, v));
    }

    function _approve(address token, address spender, uint256 v) private {
        _call(token, abi.encodeWithSelector(0x095ea7b3, spender, v));
    }

    function _balanceOf(address token, address who) private view returns (uint256) {
        (bool ok, bytes memory ret) = token.staticcall(abi.encodeWithSelector(0x70a08231, who));
        if (!ok || ret.length < 32) revert TransferFailed();
        return abi.decode(ret, (uint256));
    }
}
