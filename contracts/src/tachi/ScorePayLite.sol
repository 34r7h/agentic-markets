// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IERC20Lite {
    function transfer(address to, uint256 value) external returns (bool);
    function transferFrom(address from, address to, uint256 value) external returns (bool);
}

/// @title ScorePayLite
/// @notice Paid by the score, on Tachi Bitcoin Signet. A buyer escrows a job's price for a seller; the buyer's checker
///         (the `verifier`) re-derives the answer, scores it 0 to 100, and one `release` pays the seller score% of the
///         price and returns the rest to the buyer. The Sepolia ScorePayEscrow does the same with an EIP-712 verifier
///         signature and ERC-8004 reputation; Tachi has no ERC-8004 registry, so this cut keeps the payout rule and
///         the event shape, and every settlement is mirrored to the same Hedera topic as the Sepolia ones.
/// @dev    Fits Tachi's 1,000,000 gas per transaction: no loops, at most one fresh escrow slot pair per call.
contract ScorePayLite {
    struct Escrow {
        address buyer;   // who funded, and who gets the refund
        uint96 amount;   // the escrowed price
        address payee;   // the seller's payee
        bool open;       // funded and not yet released
    }

    IERC20Lite public immutable token;
    address public immutable verifier;
    mapping(bytes32 => Escrow) public escrows;

    event Funded(bytes32 indexed escrowId, address indexed buyer, address indexed payee, uint256 amount, string job);
    event Released(
        bytes32 indexed escrowId, address indexed buyer, address indexed payee, uint256 paid, uint256 refunded, bytes32 resultHash, uint8 score
    );

    error NotVerifier();
    error ZeroAddress();
    error SelfDealing();
    error EscrowExists();
    error NotOpen();
    error BadScore();
    error BadAmount();
    error TransferFailed();

    constructor(address token_, address verifier_) {
        if (token_ == address(0) || verifier_ == address(0)) revert ZeroAddress();
        token = IERC20Lite(token_);
        verifier = verifier_;
    }

    /// @notice Escrow `amount` for `payee` under a new `escrowId`; the caller is the buyer.
    function fund(bytes32 escrowId, address payee, uint256 amount, string calldata job) external {
        if (payee == address(0)) revert ZeroAddress();
        if (payee == verifier || payee == msg.sender) revert SelfDealing();
        if (amount == 0 || amount > type(uint96).max) revert BadAmount();
        if (escrows[escrowId].buyer != address(0)) revert EscrowExists();
        escrows[escrowId] = Escrow({buyer: msg.sender, amount: uint96(amount), payee: payee, open: true});
        if (!token.transferFrom(msg.sender, address(this), amount)) revert TransferFailed();
        emit Funded(escrowId, msg.sender, payee, amount, job);
    }

    /// @notice Settle `escrowId` by the checker's `score`: the payee takes score% of the price, the buyer the rest.
    function release(bytes32 escrowId, bytes32 resultHash, uint8 score) external {
        if (msg.sender != verifier) revert NotVerifier();
        if (score > 100) revert BadScore();
        Escrow storage e = escrows[escrowId];
        if (!e.open) revert NotOpen();
        e.open = false;
        uint256 amount = e.amount;
        uint256 paid = (amount * score) / 100;
        uint256 refunded = amount - paid;
        if (paid != 0 && !token.transfer(e.payee, paid)) revert TransferFailed();
        if (refunded != 0 && !token.transfer(e.buyer, refunded)) revert TransferFailed();
        emit Released(escrowId, e.buyer, e.payee, paid, refunded, resultHash, score);
    }
}
