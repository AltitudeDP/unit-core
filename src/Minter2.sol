// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.27;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {NoncesUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/NoncesUpgradeable.sol";
import {EIP712Upgradeable} from "@openzeppelin/contracts-upgradeable/utils/cryptography/EIP712Upgradeable.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {PausableUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/PausableUpgradeable.sol";
import {ReentrancyGuardUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/ReentrancyGuardUpgradeable.sol";
import {Unit} from "./Unit.sol";
import {StakedUnit} from "./StakedUnit.sol";
import {ProtocolAccess} from "./access/ProtocolAccess.sol";
import {IPSM, IGemJoin} from "./interfaces/IPSM.sol";
import {ICErc20, IMultiMerkleDistributor} from "./interfaces/IJustLend.sol";

contract Minter2 is
    ProtocolAccess,
    EIP712Upgradeable,
    NoncesUpgradeable,
    PausableUpgradeable,
    ReentrancyGuardUpgradeable
{
    using SafeERC20 for IERC20;
    using ECDSA for bytes32;

    uint8 private constant UNIT_DECIMALS = 6;
    uint8 private constant USDD_DECIMALS = 18;
    uint256 private constant USDD_TO_UNIT_SCALE = 10 ** (USDD_DECIMALS - UNIT_DECIMALS);
    uint256 private constant PSM_FEE_SCALE = 1e18;
    uint256 private constant JUSTLEND_RATE_SCALE = 1e18;

    bytes32 public constant SIGNER_ROLE = keccak256("SIGNER_ROLE");
    bytes32 public constant DISTRIBUTOR_ROLE = keccak256("DISTRIBUTOR_ROLE");
    bytes32 public constant KEEPER_ROLE = keccak256("KEEPER_ROLE");

    struct Integrations {
        IERC20 usdt;
        IERC20 usdd;
        IPSM psm;
        ICErc20 jUsdd;
        address justLendDistributor;
    }

    /// @custom:storage-location erc7201:unit.storage.Minter2
    struct MinterStorage {
        Unit unit;
        StakedUnit stakedUnit;
        Integrations integrations;
    }

    // erc7201("unit.storage.Minter2")
    bytes32 private constant MINTER_STORAGE_LOCATION =
        0x0a8912ac0c28fac623bba5a49c37f9884aa526e2b28d6b479d95743933b68600;

    bytes32 public constant MINT_TYPEHASH =
        keccak256("Mint(address account,uint256 assets,bool stake,uint256 nonce,uint256 deadline)");
    bytes32 public constant REDEEM_TYPEHASH =
        keccak256("Redeem(address account,uint256 assets,bool unstake,uint256 nonce,uint256 deadline)");

    event Minted(address indexed account, uint256 assets);
    event Redeemed(address indexed account, uint256 assets);
    event NativeValueReceived(address indexed sender, uint256 amount);
    event RewardsDistributed(address indexed distributor, uint256 claimedUSDD, uint256 mintedUNIT);

    error ZeroAddress();
    error PermitExpired();
    error OperationFailed();
    error InvalidIntegration();
    error InsufficientOutput();
    error TransferFeeActive();

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(address admin_, Unit unit_, StakedUnit stakedUnit_, Integrations calldata integrations)
        external
        initializer
    {
        if (admin_ == address(0) || address(unit_) == address(0) || address(stakedUnit_) == address(0)) {
            revert ZeroAddress();
        }

        __ProtocolAccess_init(admin_);
        __EIP712_init("Unit Minter", "3");
        __Nonces_init();
        __Pausable_init();
        __ReentrancyGuard_init();

        address gemJoin = _validateIntegrations(unit_, stakedUnit_, integrations);
        MinterStorage storage store = _minterStorage();
        store.unit = unit_;
        store.stakedUnit = stakedUnit_;
        store.integrations = integrations;

        // TRON USDT payouts use transferFrom from the proxy itself.
        integrations.usdt.forceApprove(address(this), type(uint256).max);
        integrations.usdt.forceApprove(gemJoin, type(uint256).max);
        IERC20(address(unit_)).forceApprove(address(stakedUnit_), type(uint256).max);
    }

    function UNIT() external view returns (Unit) {
        return _minterStorage().unit;
    }

    function stakedUnit() external view returns (StakedUnit) {
        return _minterStorage().stakedUnit;
    }

    function USDT() external view returns (IERC20) {
        return _minterStorage().integrations.usdt;
    }

    function USDD() external view returns (IERC20) {
        return _minterStorage().integrations.usdd;
    }

    function PSM() external view returns (IPSM) {
        return _minterStorage().integrations.psm;
    }

    function jUSDD() external view returns (ICErc20) {
        return _minterStorage().integrations.jUsdd;
    }

    function JUSTLEND_DISTRIBUTOR() external view returns (address) {
        return _minterStorage().integrations.justLendDistributor;
    }

    receive() external payable {
        emit NativeValueReceived(msg.sender, msg.value);
    }

    function pause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _pause();
    }

    function unpause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _unpause();
    }

    function mint(uint256 assets, bool stake, uint256 minUnitOut, uint256 deadline, bytes calldata signature)
        external
        whenNotPaused
        nonReentrant
    {
        address account = _msgSender();
        _checkPermit(
            _hashTypedDataV4(
                keccak256(abi.encode(MINT_TYPEHASH, account, assets, stake, _useNonce(account), deadline))
            ),
            deadline,
            signature
        );
        uint256 unitToMint = _mintInternal(account, assets);
        if (assets == 0 || unitToMint == 0 || unitToMint < minUnitOut) revert InsufficientOutput();

        MinterStorage storage store = _minterStorage();
        if (stake) {
            store.unit.mint(address(this), unitToMint);
            if (!store.stakedUnit.deposit(unitToMint, account)) revert OperationFailed();
        } else {
            store.unit.mint(account, unitToMint);
        }
        emit Minted(account, unitToMint);
    }

    function redeem(uint256 assets, bool unstake, uint256 minUsdtOut, uint256 deadline, bytes calldata signature)
        external
        whenNotPaused
        nonReentrant
    {
        address account = _msgSender();
        _checkPermit(
            _hashTypedDataV4(
                keccak256(abi.encode(REDEEM_TYPEHASH, account, assets, unstake, _useNonce(account), deadline))
            ),
            deadline,
            signature
        );
        MinterStorage storage store = _minterStorage();
        if (unstake) {
            if (!store.stakedUnit.withdraw(assets, address(this), account)) revert OperationFailed();
            store.unit.burn(assets);
        } else {
            store.unit.burnFrom(account, assets);
        }
        IERC20 usdt = store.integrations.usdt;
        uint256 balanceBefore = usdt.balanceOf(account);
        _redeemInternal(account, assets);
        uint256 actualOut = usdt.balanceOf(account) - balanceBefore;
        if (assets == 0 || actualOut == 0 || actualOut < minUsdtOut) revert InsufficientOutput();
    }

    /// @notice Atomically claims rewards from JustLend, wraps them to jUSDD, and mints UNIT to the distributor.
    function claimAndDistributeRewards(IMultiMerkleDistributor.ClaimParam[] calldata claims, address distributor)
        external
        onlyRole(KEEPER_ROLE)
        whenNotPaused
        nonReentrant
    {
        _checkRole(DISTRIBUTOR_ROLE, distributor);
        MinterStorage storage store = _minterStorage();
        IERC20 usdd = store.integrations.usdd;
        uint256 balanceBefore = usdd.balanceOf(address(this));
        IMultiMerkleDistributor(store.integrations.justLendDistributor).multiClaim(claims);
        uint256 claimed = usdd.balanceOf(address(this)) - balanceBefore;
        if (claimed == 0) return;

        uint256 unitToMint = _depositToJustLend(claimed);
        if (unitToMint > 0) {
            store.unit.mint(distributor, unitToMint);
            emit RewardsDistributed(distributor, claimed, unitToMint);
        }
    }

    /// @notice Transfers tokens held by the minter, including collateral during a migration.
    function withdraw(IERC20 token, address to, uint256 amount) external onlyRole(DEFAULT_ADMIN_ROLE) nonReentrant {
        token.forceApprove(address(this), type(uint256).max);
        token.safeTransferFrom(address(this), to, amount);
    }

    /// @notice Executes a privileged integration call from the minter.
    function executeCall(address target, uint256 value, bytes calldata data)
        external
        payable
        onlyRole(DEFAULT_ADMIN_ROLE)
        nonReentrant
        returns (bytes memory)
    {
        if (target == address(0)) revert ZeroAddress();

        (bool success, bytes memory returndata) = target.call{value: value}(data);
        if (!success) revert OperationFailed();
        return returndata;
    }

    function _validateIntegrations(Unit unit_, StakedUnit stakedUnit_, Integrations calldata integrations)
        private
        view
        returns (address gemJoin)
    {
        if (
            address(unit_).code.length == 0 || address(stakedUnit_).code.length == 0
                || address(integrations.usdt).code.length == 0 || address(integrations.usdd).code.length == 0
                || address(integrations.psm).code.length == 0 || address(integrations.jUsdd).code.length == 0
                || integrations.justLendDistributor.code.length == 0
        ) revert InvalidIntegration();

        if (
            stakedUnit_.asset() != address(unit_) || unit_.decimals() != UNIT_DECIMALS
                || stakedUnit_.decimals() != UNIT_DECIMALS
                || IERC20Metadata(address(integrations.usdt)).decimals() != UNIT_DECIMALS
                || IERC20Metadata(address(integrations.usdd)).decimals() != USDD_DECIMALS
        ) revert InvalidIntegration();

        gemJoin = integrations.psm.gemJoin();
        if (
            gemJoin.code.length == 0 || IGemJoin(gemJoin).gem() != address(integrations.usdt)
                || integrations.jUsdd.underlying() != address(integrations.usdd)
        ) revert InvalidIntegration();
    }

    function _mintInternal(address account, uint256 assets) private returns (uint256) {
        Integrations storage integrations = _minterStorage().integrations;
        IERC20 usdt = integrations.usdt;
        IERC20 usdd = integrations.usdd;
        uint256 balanceBefore = usdt.balanceOf(address(this));
        usdt.safeTransferFrom(account, address(this), assets);
        uint256 received = usdt.balanceOf(address(this)) - balanceBefore;
        if (received != assets) revert TransferFeeActive();

        uint256 usddBefore = usdd.balanceOf(address(this));
        integrations.psm.sellGem(address(this), received);
        uint256 usddReceived = usdd.balanceOf(address(this)) - usddBefore;

        uint256 unitToMint = _depositToJustLend(usddReceived);
        if (assets > 0 && unitToMint == 0) revert OperationFailed();
        return unitToMint;
    }

    function _depositToJustLend(uint256 usddAmount) private returns (uint256) {
        if (usddAmount == 0) return 0;
        MinterStorage storage store = _minterStorage();
        IERC20 usdd = store.integrations.usdd;
        ICErc20 jUsdd = store.integrations.jUsdd;
        uint256 sharesBefore = jUsdd.balanceOf(address(this));
        usdd.forceApprove(address(jUsdd), usddAmount);
        if (jUsdd.mint(usddAmount) != 0) revert OperationFailed();
        usdd.forceApprove(address(jUsdd), 0);
        uint256 sharesReceived = jUsdd.balanceOf(address(this)) - sharesBefore;
        if (sharesReceived == 0) revert OperationFailed();

        uint256 rate = jUsdd.exchangeRateStored();
        uint256 creditedBacking = Math.mulDiv(sharesReceived, rate, JUSTLEND_RATE_SCALE);
        uint256 nominalUnits = usddAmount / USDD_TO_UNIT_SCALE;
        uint256 nominalBacking = nominalUnits * USDD_TO_UNIT_SCALE;

        uint256 maxLoss = Math.min(Math.ceilDiv(rate, JUSTLEND_RATE_SCALE), USDD_TO_UNIT_SCALE - 1);
        if (nominalBacking > creditedBacking) {
            uint256 loss = nominalBacking - creditedBacking;
            if (loss > maxLoss) revert OperationFailed();
        }

        uint256 backing =
            usdd.balanceOf(address(this)) + Math.mulDiv(jUsdd.balanceOf(address(this)), rate, JUSTLEND_RATE_SCALE);
        uint256 required = (store.unit.totalSupply() + nominalUnits) * USDD_TO_UNIT_SCALE;
        if (backing + USDD_TO_UNIT_SCALE < required) revert OperationFailed();

        return nominalUnits;
    }

    function _redeemInternal(address account, uint256 assets) private {
        Integrations storage integrations = _minterStorage().integrations;
        IERC20 usdd = integrations.usdd;
        IPSM psm = integrations.psm;
        uint256 tout = psm.tout();
        uint256 gemAmt = Math.mulDiv(assets, PSM_FEE_SCALE, PSM_FEE_SCALE + tout);
        uint256 nominalUsdd = gemAmt * USDD_TO_UNIT_SCALE;
        uint256 usddRequired = nominalUsdd + Math.mulDiv(nominalUsdd, tout, PSM_FEE_SCALE);
        uint256 usddBalance = usdd.balanceOf(address(this));
        if (usddRequired > usddBalance && integrations.jUsdd.redeemUnderlying(usddRequired - usddBalance) != 0) {
            revert OperationFailed();
        }
        usdd.forceApprove(address(psm), usddRequired);
        psm.buyGem(address(this), gemAmt);
        usdd.forceApprove(address(psm), 0);
        integrations.usdt.safeTransferFrom(address(this), account, gemAmt);
        emit Redeemed(account, gemAmt);
    }

    function _checkPermit(bytes32 digest, uint256 deadline, bytes calldata signature) private view {
        if (block.timestamp > deadline) revert PermitExpired();
        _checkRole(SIGNER_ROLE, digest.recover(signature));
    }

    function _minterStorage() private pure returns (MinterStorage storage store) {
        assembly ("memory-safe") {
            store.slot := MINTER_STORAGE_LOCATION
        }
    }
}
