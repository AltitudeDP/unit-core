// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.27;

import {SafeERC20, IERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";
import {Ownable2StepUpgradeable} from "@openzeppelin/contracts-upgradeable/access/Ownable2StepUpgradeable.sol";

contract CumulativeMerkleDrop is Ownable2StepUpgradeable {
    using SafeERC20 for IERC20;

    /// @custom:storage-location erc7201:unit.storage.CumulativeMerkleDrop
    struct DropStorage {
        IERC20 token;
        bytes32 merkleRoot;
        mapping(address => uint256) cumulativeClaimed;
        address rootPublisher;
    }

    // erc7201("unit.storage.CumulativeMerkleDrop")
    bytes32 private constant DROP_STORAGE_LOCATION = 0xd73ed6efab81a029abb230ecaa8328daf8878c4c5673cc62485472dfd15c2100;

    event MerkleRootUpdated(bytes32 indexed newRoot);
    event RootPublisherUpdated(address indexed previousPublisher, address indexed newPublisher);
    event Claimed(address indexed account, uint256 amount);

    error CannotRenounceOwnership();
    error InvalidToken();
    error ZeroRoot();

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(address owner_, IERC20 token_, bytes32 merkleRoot_) external initializer {
        if (address(token_).code.length == 0) revert InvalidToken();
        __Ownable_init(owner_);
        __Ownable2Step_init();
        DropStorage storage store = _dropStorage();
        store.token = token_;
        store.merkleRoot = merkleRoot_;
    }

    function token() external view returns (IERC20) {
        return _dropStorage().token;
    }

    function merkleRoot() external view returns (bytes32) {
        return _dropStorage().merkleRoot;
    }

    function cumulativeClaimed(address account) external view returns (uint256) {
        return _dropStorage().cumulativeClaimed[account];
    }

    function rootPublisher() external view returns (address) {
        return _dropStorage().rootPublisher;
    }

    function renounceOwnership() public view override onlyOwner {
        revert CannotRenounceOwnership();
    }

    /// @notice Delegates root publication. The zero address revokes the delegation.
    function setRootPublisher(address newPublisher) external onlyOwner {
        DropStorage storage store = _dropStorage();
        address previousPublisher = store.rootPublisher;
        store.rootPublisher = newPublisher;
        emit RootPublisherUpdated(previousPublisher, newPublisher);
    }

    function setMerkleRoot(bytes32 newRoot) external {
        DropStorage storage store = _dropStorage();
        address publisher = store.rootPublisher;
        if (publisher == address(0) || _msgSender() != publisher) _checkOwner();
        if (newRoot == bytes32(0)) revert ZeroRoot();
        store.merkleRoot = newRoot;
        emit MerkleRootUpdated(newRoot);
    }

    function claim(
        address account,
        uint256 cumulativeAmount,
        bytes32 expectedMerkleRoot,
        bytes32[] calldata merkleProof
    ) external {
        DropStorage storage store = _dropStorage();
        require(store.merkleRoot == expectedMerkleRoot, "Merkle root changed");

        bytes32 leaf = keccak256(abi.encodePacked(account, cumulativeAmount));
        require(MerkleProof.verify(merkleProof, store.merkleRoot, leaf), "Invalid proof");

        uint256 claimed = store.cumulativeClaimed[account];
        require(cumulativeAmount > claimed, "Nothing to claim");

        uint256 amountToClaim = cumulativeAmount - claimed;
        store.cumulativeClaimed[account] = cumulativeAmount;

        store.token.safeTransfer(account, amountToClaim);
        emit Claimed(account, amountToClaim);
    }

    function _dropStorage() private pure returns (DropStorage storage store) {
        assembly ("memory-safe") {
            store.slot := DROP_STORAGE_LOCATION
        }
    }
}
