// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// ERC-8004 IdentityRegistry (Ethereum Sepolia 0x8004A818BFB912233c491871b3d84c89A494BD9e).
interface IIdentityRegistry {
    function ownerOf(uint256 agentId) external view returns (address);
    function getAgentWallet(uint256 agentId) external view returns (address);
}

/// ERC-8004 ReputationRegistry (Ethereum Sepolia 0x8004B663056A597Dffe9eCcC1965A193B7388713).
interface IReputationRegistry {
    function giveFeedback(
        uint256 agentId,
        int128 value,
        uint8 valueDecimals,
        string calldata tag1,
        string calldata tag2,
        string calldata endpoint,
        string calldata feedbackURI,
        bytes32 feedbackHash
    ) external;
}

interface IERC20 {
    function transfer(address to, uint256 value) external returns (bool);
    function transferFrom(address from, address to, uint256 value) external returns (bool);
}

/// EIP-3009 (Circle's USDC supports it: EIP-712 domain name "USDC", version "2").
interface IERC3009 {
    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external;
}

interface IERC1271 {
    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4);
}

/// @title ScorePayEscrow
/// @notice Paid by the score: ProofPayEscrow with the payout split by the verifier's score. A release of score s pays
///         the worker amount * s / 100 and returns the rest to the requester in the same call, so a wrong answer costs
///         the seller and not the buyer; a 0 refunds everything and still writes the 0 to the worker's reputation.
///         Everything else is ProofPayEscrow's:
///         Verify-then-pay for agent work on Ethereum Sepolia. A requester locks a stablecoin payment for one task,
///         naming the worker by its ERC-8004 agentId and naming a verifier. The money moves only when the
///         verifier's EIP-712 signature over the task's result hash is presented; it then goes to the agent's
///         registered wallet and the escrow records ERC-8004 reputation feedback for the agent. Every feedback
///         entry written by this contract is therefore backed by a paid, verifier-signed task, so
///         getSummary(agentId, [escrow], "proofpay", "") reads reputation that cannot be farmed for free.
///         A task the verifier rejects, or one not released by its deadline, refunds the requester.
///         Escrows are keyed by escrowId = keccak256(requester, taskId): a task id is the requester's own name for
///         the work, so nobody else can occupy it, and every verifier signature names one requester's escrow.
contract ScorePayEscrow {
    enum Status { None, Funded, Released, Refunded }

    struct Task {
        address requester;
        address token;
        uint256 amount;
        uint256 agentId;
        address verifier;
        uint64 deadline;
        Status status;
    }

    IIdentityRegistry public immutable identity;
    IReputationRegistry public immutable reputation;

    string public constant FEEDBACK_TAG = "proofpay";
    /// Gas reserved for the reputation write. A release that cannot afford it reverts, so a relayer cannot starve the
    /// feedback while still moving the money. Set per deployment because gas schedules differ by chain and fork: a
    /// cold giveFeedback measured 837,602 gas on Ethereum Sepolia (2026-12-05); the live escrow reserves 1,200,000.
    uint256 public immutable FEEDBACK_GAS;

    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 public constant RELEASE_TYPEHASH = keccak256("Release(bytes32 escrowId,bytes32 resultHash,uint8 score)");
    bytes32 public constant REJECT_TYPEHASH = keccak256("Reject(bytes32 escrowId,bytes32 reasonHash)");

    bytes32 private immutable _domainSeparator;
    uint256 private immutable _chainId;

    /// escrowId => task
    mapping(bytes32 => Task) public tasks;

    event Funded(bytes32 indexed escrowId, address indexed requester, uint256 indexed agentId, bytes32 taskId, address token, uint256 amount, address verifier, uint64 deadline);
    event Released(bytes32 indexed escrowId, uint256 indexed agentId, address indexed payee, uint256 paid, uint256 refunded, bytes32 resultHash, uint8 score);
    event FeedbackRecorded(bytes32 indexed escrowId, uint256 indexed agentId, bool ok);
    event Refunded(bytes32 indexed escrowId, address indexed requester, uint256 amount, bytes32 reasonHash);

    error TaskExists();
    error NotFunded();
    error BadParams();
    error UnknownAgent();
    error BadSignature();
    error TooEarly();
    error TransferFailed();
    error NonceMismatch();
    error InsufficientGas();
    error SelfDealing();

    constructor(IIdentityRegistry identity_, IReputationRegistry reputation_, uint256 feedbackGas_) {
        if (feedbackGas_ < 100_000) revert InsufficientGas();
        FEEDBACK_GAS = feedbackGas_;
        identity = identity_;
        reputation = reputation_;
        _chainId = block.chainid;
        _domainSeparator = _buildDomainSeparator();
    }

    // ------------------------------------------------------------------ funding

    /// @notice Lock `amount` of `token` for the caller's task `taskId` (requires a prior ERC-20 approve).
    /// @return escrowId keccak256(abi.encode(msg.sender, taskId)), the id every later call names.
    function fund(bytes32 taskId, address token, uint256 amount, uint256 agentId, address verifier, uint64 deadline)
        external
        returns (bytes32 escrowId)
    {
        escrowId = _open(taskId, msg.sender, token, amount, agentId, verifier, deadline);
        if (!IERC20(token).transferFrom(msg.sender, address(this), amount)) revert TransferFailed();
    }

    /// @notice Fund with an EIP-3009 receiveWithAuthorization signed by `from`: no approve transaction, and anyone
    ///         (a relayer, the worker, an agent framework) may submit it. The authorization's nonce MUST equal
    ///         fundingNonce(...) so the requester's one signature also fixes the worker, verifier and deadline;
    ///         a relayer cannot redirect the money to a different agent or verifier.
    function fundWithAuthorization(
        bytes32 taskId,
        address token,
        address from,
        uint256 amount,
        uint256 agentId,
        address verifier,
        uint64 deadline,
        uint256 validAfter,
        uint256 validBefore,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external returns (bytes32 escrowId) {
        bytes32 nonce = fundingNonce(taskId, token, amount, agentId, verifier, deadline);
        escrowId = _open(taskId, from, token, amount, agentId, verifier, deadline);
        IERC3009(token).receiveWithAuthorization(from, address(this), amount, validAfter, validBefore, nonce, v, r, s);
    }

    /// @notice The EIP-3009 nonce a requester signs to fund a task through fundWithAuthorization.
    function fundingNonce(bytes32 taskId, address token, uint256 amount, uint256 agentId, address verifier, uint64 deadline)
        public
        view
        returns (bytes32)
    {
        return keccak256(abi.encode(address(this), block.chainid, taskId, token, amount, agentId, verifier, deadline));
    }

    /// @notice The escrow a requester's task id names.
    function escrowIdOf(address requester, bytes32 taskId) public pure returns (bytes32) {
        return keccak256(abi.encode(requester, taskId));
    }

    function _open(bytes32 taskId, address requester, address token, uint256 amount, uint256 agentId, address verifier, uint64 deadline)
        private
        returns (bytes32 escrowId)
    {
        escrowId = escrowIdOf(requester, taskId);
        if (tasks[escrowId].status != Status.None) revert TaskExists();
        if (amount == 0 || token == address(0) || verifier == address(0) || deadline <= block.timestamp) revert BadParams();
        address payee = _payee(agentId);
        if (payee == address(0)) revert UnknownAgent();
        // The agent's own owner or wallet can neither pay itself nor approve its own work: reputation from this
        // escrow always involves a requester and a verifier other than the agent.
        address agentOwner = _owner(agentId);
        if (requester == payee || requester == agentOwner || verifier == payee || verifier == agentOwner) revert SelfDealing();
        tasks[escrowId] = Task(requester, token, amount, agentId, verifier, deadline, Status.Funded);
        emit Funded(escrowId, requester, agentId, taskId, token, amount, verifier, deadline);
    }

    // ------------------------------------------------------------------ settlement

    /// @notice Settle by the score. `signature` is the verifier's EIP-712 Release(escrowId, resultHash, score); anyone
    ///         may submit it. The worker's ERC-8004 agentWallet (its owner when no wallet is set) gets amount * score /
    ///         100, rounded down; the requester gets the rest.
    function release(bytes32 escrowId, bytes32 resultHash, uint8 score, bytes calldata signature) external {
        Task storage t = tasks[escrowId];
        if (t.status != Status.Funded) revert NotFunded();
        if (score > 100) revert BadParams();
        bytes32 digest = _hashTypedData(keccak256(abi.encode(RELEASE_TYPEHASH, escrowId, resultHash, score)));
        if (!_validSig(t.verifier, digest, signature)) revert BadSignature();

        t.status = Status.Released;
        _payOut(escrowId, t, resultHash, score);

        // Reputation is recorded best-effort: a registry fault never blocks a payment the verifier approved.
        // The gas for it is not optional, though: a release sent with too little gas to try it reverts.
        if (gasleft() < (FEEDBACK_GAS * 64) / 63 + 10_000) revert InsufficientGas();
        bool ok;
        try reputation.giveFeedback{gas: FEEDBACK_GAS}(t.agentId, int128(uint128(score)), 0, FEEDBACK_TAG, "verified-task", "", "", resultHash) {
            ok = true;
        } catch {}
        emit FeedbackRecorded(escrowId, t.agentId, ok);
    }

    /// @dev Pays the agent score% of the escrow and returns the rest to the requester, rounding toward the requester.
    function _payOut(bytes32 escrowId, Task storage t, bytes32 resultHash, uint8 score) private {
        address payee = _payee(t.agentId);
        if (payee == address(0)) revert UnknownAgent();
        uint256 paid = (t.amount * score) / 100;
        uint256 refunded = t.amount - paid;
        if (paid > 0 && !IERC20(t.token).transfer(payee, paid)) revert TransferFailed();
        if (refunded > 0 && !IERC20(t.token).transfer(t.requester, refunded)) revert TransferFailed();
        emit Released(escrowId, t.agentId, payee, paid, refunded, resultHash, score);
    }

    /// @notice Refund the requester early on the verifier's EIP-712 Reject(escrowId, reasonHash).
    function reject(bytes32 escrowId, bytes32 reasonHash, bytes calldata signature) external {
        Task storage t = tasks[escrowId];
        if (t.status != Status.Funded) revert NotFunded();
        bytes32 digest = _hashTypedData(keccak256(abi.encode(REJECT_TYPEHASH, escrowId, reasonHash)));
        if (!_validSig(t.verifier, digest, signature)) revert BadSignature();
        _refund(escrowId, t, reasonHash);
    }

    /// @notice After the deadline, anyone may return an unreleased payment to its requester.
    function refundExpired(bytes32 escrowId) external {
        Task storage t = tasks[escrowId];
        if (t.status != Status.Funded) revert NotFunded();
        if (block.timestamp <= t.deadline) revert TooEarly();
        _refund(escrowId, t, bytes32(0));
    }

    function _refund(bytes32 escrowId, Task storage t, bytes32 reasonHash) private {
        t.status = Status.Refunded;
        if (!IERC20(t.token).transfer(t.requester, t.amount)) revert TransferFailed();
        emit Refunded(escrowId, t.requester, t.amount, reasonHash);
    }

    // ------------------------------------------------------------------ views + helpers

    function domainSeparator() public view returns (bytes32) {
        return block.chainid == _chainId ? _domainSeparator : _buildDomainSeparator();
    }

    function releaseDigest(bytes32 escrowId, bytes32 resultHash, uint8 score) external view returns (bytes32) {
        return _hashTypedData(keccak256(abi.encode(RELEASE_TYPEHASH, escrowId, resultHash, score)));
    }

    function rejectDigest(bytes32 escrowId, bytes32 reasonHash) external view returns (bytes32) {
        return _hashTypedData(keccak256(abi.encode(REJECT_TYPEHASH, escrowId, reasonHash)));
    }

    function payeeOf(uint256 agentId) external view returns (address) {
        return _payee(agentId);
    }

    function _owner(uint256 agentId) private view returns (address) {
        try identity.ownerOf(agentId) returns (address o) {
            return o;
        } catch {
            return address(0);
        }
    }

    function _payee(uint256 agentId) private view returns (address) {
        try identity.getAgentWallet(agentId) returns (address w) {
            if (w != address(0)) return w;
        } catch {}
        try identity.ownerOf(agentId) returns (address o) {
            return o;
        } catch {
            return address(0);
        }
    }

    function _buildDomainSeparator() private view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPEHASH, keccak256("ScorePay"), keccak256("1"), block.chainid, address(this)));
    }

    function _hashTypedData(bytes32 structHash) private view returns (bytes32) {
        return keccak256(abi.encodePacked("\x19\x01", domainSeparator(), structHash));
    }

    function _validSig(address signer, bytes32 digest, bytes calldata sig) private view returns (bool) {
        if (signer.code.length > 0) {
            try IERC1271(signer).isValidSignature(digest, sig) returns (bytes4 magic) {
                return magic == IERC1271.isValidSignature.selector;
            } catch {
                return false;
            }
        }
        if (sig.length != 65) return false;
        bytes32 r = bytes32(sig[0:32]);
        bytes32 s = bytes32(sig[32:64]);
        uint8 v = uint8(sig[64]);
        // Reject malleable (high-s) signatures.
        if (uint256(s) > 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0) return false;
        address rec = ecrecover(digest, v, r, s);
        return rec != address(0) && rec == signer;
    }
}
