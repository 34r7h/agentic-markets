// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

contract MockIdentity {
    mapping(uint256 => address) public owners;
    mapping(uint256 => address) public wallets;

    function set(uint256 id, address owner, address wallet) external {
        owners[id] = owner;
        wallets[id] = wallet;
    }

    function ownerOf(uint256 id) external view returns (address o) {
        o = owners[id];
        require(o != address(0), "ERC721NonexistentToken");
    }

    function getAgentWallet(uint256 id) external view returns (address) {
        return wallets[id];
    }
}

contract MockReputation {
    struct Fb { uint256 agentId; int128 value; bytes32 hash; address client; }
    Fb[] public feedback;
    bool public broken;

    function setBroken(bool b) external { broken = b; }

    function giveFeedback(uint256 agentId, int128 value, uint8, string calldata, string calldata, string calldata, string calldata, bytes32 feedbackHash) external {
        require(!broken, "registry down");
        feedback.push(Fb(agentId, value, feedbackHash, msg.sender));
    }

    function count() external view returns (uint256) { return feedback.length; }
}

contract MockToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 v) external { balanceOf[to] += v; }
    function approve(address s, uint256 v) external returns (bool) { allowance[msg.sender][s] = v; return true; }
    function transfer(address to, uint256 v) external returns (bool) {
        require(balanceOf[msg.sender] >= v, "bal");
        balanceOf[msg.sender] -= v; balanceOf[to] += v; return true;
    }
    function transferFrom(address f, address to, uint256 v) external returns (bool) {
        require(allowance[f][msg.sender] >= v, "allow");
        require(balanceOf[f] >= v, "bal");
        allowance[f][msg.sender] -= v; balanceOf[f] -= v; balanceOf[to] += v; return true;
    }
}

/// Accepts any signature an ERC-1271 wallet would: returns the magic value for one approved digest.
contract MockSmartVerifier {
    bytes32 public approved;
    function approve(bytes32 d) external { approved = d; }
    function isValidSignature(bytes32 h, bytes calldata) external view returns (bytes4) {
        return h == approved ? bytes4(0x1626ba7e) : bytes4(0xffffffff);
    }
}
