// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title LeashLite: the LEASH spending leash sized for Tachi Bitcoin Signet's EVM
/// @notice One leash per agent. It holds an ERC-20 and lets two fixed keys move it:
///         - the agent may `pay` a payee within the owner's daily cap (UTC day, `block.timestamp / 1 days`), and may
///           `request` a payment past the cap, which waits PENDING with an expiry;
///         - the owner sets the cap, approves or cancels a request, rotates or revokes the agent, and withdraws.
///         The agent cannot raise its own cap, approve its own request, or move funds any other way: every owner
///         function reverts `NotOwner` for it, and every agent function reverts `NotAgent` for anyone else.
/// @dev    Same semantics, status codes, event names and error names as `LeashPolicy` (contracts/src/LeashPolicy.sol),
///         with two differences forced by the chain: the role check lives in this contract instead of a Bloxchain
///         guarded account, and a payment is a direct ERC-20 transfer to the payee instead of a ProofPayEscrow lock
///         (the ERC-8004 registries the escrow needs are not deployed on Tachi). Every call stays far under Tachi's
///         1,000,000 gas per transaction, and the creation code under its 49,152-byte init-code limit.
contract LeashLite {
    uint8 internal constant NONE = 0;
    uint8 internal constant PENDING = 1;
    uint8 internal constant APPROVED = 2;
    uint8 internal constant CANCELLED = 3;
    uint8 internal constant EXPIRED = 4; // reported by requestOf only: a PENDING request past expiresAt
    uint64 internal constant MAX_TTL = 30 days;

    struct Request {
        address token;
        uint64 expiresAt;
        uint8 status;
        address to;
        uint256 amount;
        bytes32 taskId;
    }

    address public immutable owner;
    address public agent;
    uint256 public requestCount;

    mapping(address token => uint256) public dailyCap;
    mapping(address token => mapping(uint256 day => uint256)) public spentOn;
    mapping(uint256 id => Request) private _requests;

    event CapSet(address indexed account, address indexed token, uint256 cap);
    event Paid(address indexed account, address indexed token, address indexed to, uint256 amount, bytes32 taskId);
    event Requested(address indexed account, uint256 indexed id, uint256 maxIn, uint64 expiresAt);
    event Approved(uint256 indexed id, bytes32 escrowId); // escrowId carries the request's taskId: no escrow here
    event Cancelled(uint256 indexed id);
    event AgentSet(address indexed agent);
    event Withdrawn(address indexed token, address indexed to, uint256 amount);

    error CapExceeded(uint256 spent, uint256 amount, uint256 cap);
    error NotPending();
    error Expired();
    error BadPayment();
    error BadTtl();
    error TransferFailed();
    error ZeroAddress();
    error NotOwner();
    error NotAgent();
    error OwnerIsAgent();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier onlyAgent() {
        if (msg.sender != agent || msg.sender == address(0)) revert NotAgent();
        _;
    }

    constructor(address owner_, address agent_) {
        if (owner_ == address(0) || agent_ == address(0)) revert ZeroAddress();
        if (owner_ == agent_) revert OwnerIsAgent();
        owner = owner_;
        agent = agent_;
        emit AgentSet(agent_);
    }

    // ------------------------------------------------------------------ owner role

    /// @notice Set the daily cap for `token`, counted in what the leash pays out per UTC day.
    function setDailyCap(address token, uint256 cap) external onlyOwner {
        if (token == address(0)) revert ZeroAddress();
        dailyCap[token] = cap;
        emit CapSet(address(this), token, cap);
    }

    /// @notice Pay pending request `id` past the cap, by the owner's consent. It still counts toward today's spend.
    function approve(uint256 id) external onlyOwner {
        Request storage r = _requests[id];
        if (r.status != PENDING) revert NotPending();
        if (block.timestamp > r.expiresAt) revert Expired();
        r.status = APPROVED;
        (address token, address to, uint256 amount, bytes32 taskId) = (r.token, r.to, r.amount, r.taskId);
        spentOn[token][_today()] += amount;
        _transfer(token, to, amount);
        emit Paid(address(this), token, to, amount, taskId);
        emit Approved(id, taskId);
    }

    /// @notice Cancel pending (or expired) request `id`. Nothing moves.
    function cancel(uint256 id) external onlyOwner {
        Request storage r = _requests[id];
        if (r.status != PENDING) revert NotPending();
        r.status = CANCELLED;
        emit Cancelled(id);
    }

    /// @notice Rotate the agent key, or revoke it with address(0). The owner can never be the agent.
    function setAgent(address agent_) external onlyOwner {
        if (agent_ == owner) revert OwnerIsAgent();
        agent = agent_;
        emit AgentSet(agent_);
    }

    /// @notice Take funds back out of the leash. Not counted against the cap: the owner is not leashed.
    function withdraw(address token, address to, uint256 amount) external onlyOwner {
        if (to == address(0)) revert ZeroAddress();
        _transfer(token, to, amount);
        emit Withdrawn(token, to, amount);
    }

    // ------------------------------------------------------------------ agent role

    /// @notice Pay `amount` of `token` to `to` within today's cap.
    function pay(address token, address to, uint256 amount, bytes32 taskId) external onlyAgent {
        _check(token, to, amount);
        uint256 day = _today();
        uint256 spent = spentOn[token][day];
        uint256 cap = dailyCap[token];
        if (amount > cap || spent > cap - amount) revert CapExceeded(spent, amount, cap);
        spentOn[token][day] = spent + amount;
        _transfer(token, to, amount);
        emit Paid(address(this), token, to, amount, taskId);
    }

    /// @notice File a payment for the owner's review. Nothing moves until the owner approves it within `ttl` seconds.
    function request(address token, address to, uint256 amount, bytes32 taskId, uint64 ttl)
        external
        onlyAgent
        returns (uint256 id)
    {
        _check(token, to, amount);
        if (ttl == 0 || ttl > MAX_TTL) revert BadTtl();
        id = ++requestCount;
        uint64 expiresAt = uint64(block.timestamp) + ttl;
        _requests[id] = Request(token, expiresAt, PENDING, to, amount, taskId);
        emit Requested(address(this), id, amount, expiresAt);
    }

    // ------------------------------------------------------------------ views

    function spentToday(address token) external view returns (uint256) {
        return spentOn[token][_today()];
    }

    function remainingToday(address token) external view returns (uint256) {
        uint256 cap = dailyCap[token];
        uint256 spent = spentOn[token][_today()];
        return spent >= cap ? 0 : cap - spent;
    }

    /// @notice A request and its status (PENDING past expiresAt reads EXPIRED).
    function requestOf(uint256 id)
        external
        view
        returns (address token, address to, uint256 amount, bytes32 taskId, uint8 status, uint64 expiresAt)
    {
        Request storage r = _requests[id];
        status = r.status;
        if (status == PENDING && block.timestamp > r.expiresAt) status = EXPIRED;
        return (r.token, r.to, r.amount, r.taskId, status, r.expiresAt);
    }

    // ------------------------------------------------------------------ internals

    function _today() private view returns (uint256) {
        return block.timestamp / 1 days;
    }

    function _check(address token, address to, uint256 amount) private pure {
        if (token == address(0) || to == address(0)) revert ZeroAddress();
        if (amount == 0) revert BadPayment();
    }

    // Tolerate ERC-20s that return nothing as well as those that return bool. State is written before this call.
    function _transfer(address token, address to, uint256 v) private {
        (bool ok, bytes memory ret) = token.call(abi.encodeWithSelector(0xa9059cbb, to, v));
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool))) || token.code.length == 0) revert TransferFailed();
    }
}
