// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.27;

import {
    AccessControlDefaultAdminRulesUpgradeable
} from "@openzeppelin/contracts-upgradeable/access/extensions/AccessControlDefaultAdminRulesUpgradeable.sol";

abstract contract ProtocolAccess is AccessControlDefaultAdminRulesUpgradeable {
    function __ProtocolAccess_init(address admin) internal onlyInitializing {
        __AccessControlDefaultAdminRules_init(0, admin);
    }

    function beginDefaultAdminTransfer(address newAdmin) public override {
        if (newAdmin == address(0)) revert AccessControlInvalidDefaultAdmin(newAdmin);
        super.beginDefaultAdminTransfer(newAdmin);
    }
}
