// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.27;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {
    ERC20WrapperUpgradeable
} from "@openzeppelin/contracts-upgradeable/token/ERC20/extensions/ERC20WrapperUpgradeable.sol";

contract StakedUnit is ERC20WrapperUpgradeable {
    error NonTransferable();
    error InvalidUnderlying();

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(IERC20 underlyingToken) external initializer {
        if (address(underlyingToken).code.length == 0) revert InvalidUnderlying();
        __ERC20_init("Staked unitUSD", "sunitUSD");
        __ERC20Wrapper_init(underlyingToken);
    }

    function asset() external view returns (address) {
        return address(underlying());
    }

    function deposit(uint256 amount, address receiver) external returns (bool) {
        return depositFor(receiver, amount);
    }

    function withdraw(uint256 amount, address receiver, address owner) external returns (bool) {
        address caller = _msgSender();
        if (owner != caller) {
            _spendAllowance(owner, caller, amount);
        }
        _burn(owner, amount);
        SafeERC20.safeTransfer(underlying(), receiver, amount);
        return true;
    }

    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0)) revert NonTransferable();
        super._update(from, to, value);
    }
}
