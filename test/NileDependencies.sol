// SPDX-License-Identifier: MIT
pragma solidity 0.8.27;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20, SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

// Test dependencies shared by the Foundry suite and the Nile deployment scripts.
contract NileUSDD is ERC20 {
    constructor() ERC20("Nile Test USDD", "testUSDD") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function burn(uint256 amount) external {
        _burn(msg.sender, amount);
    }
}

contract NilePSM {
    using SafeERC20 for IERC20;
    IERC20 public immutable gem;
    NileUSDD public immutable usdd;

    constructor(IERC20 gem_, NileUSDD usdd_) {
        gem = gem_;
        usdd = usdd_;
    }

    function gemJoin() external view returns (address) {
        return address(this);
    }

    function tout() external pure returns (uint256) {
        return 0;
    }

    function sellGem(address usr, uint256 amount) external {
        gem.safeTransferFrom(msg.sender, address(this), amount);
        usdd.mint(usr, amount * 1e12);
    }

    function buyGem(address usr, uint256 amount) external {
        IERC20(address(usdd)).safeTransferFrom(msg.sender, address(this), amount * 1e12);
        usdd.burn(amount * 1e12);
        uint256 beforeBalance = gem.balanceOf(usr);
        (bool ok,) = address(gem).call(abi.encodeCall(IERC20.transfer, (usr, amount)));
        uint256 afterBalance = gem.balanceOf(usr);
        require(ok && afterBalance >= beforeBalance && afterBalance - beforeBalance == amount, "USDT transfer failed");
    }
}

contract NileJUSDD is ERC20 {
    using SafeERC20 for IERC20;
    IERC20 public immutable underlying;

    constructor(IERC20 token) ERC20("Nile Test jUSDD", "testjUSDD") {
        underlying = token;
    }

    function exchangeRateStored() external pure returns (uint256) {
        return 1e18;
    }

    function mint(uint256 amount) external returns (uint256) {
        underlying.safeTransferFrom(msg.sender, address(this), amount);
        _mint(msg.sender, amount);
        return 0;
    }

    function redeemUnderlying(uint256 amount) external returns (uint256) {
        _burn(msg.sender, amount);
        underlying.safeTransfer(msg.sender, amount);
        return 0;
    }
}

contract NileRewards {
    struct ClaimParam {
        uint256 merkleIndex;
        uint256 index;
        uint256[] amounts;
        bytes32[] merkleProof;
    }

    function multiClaim(ClaimParam[] calldata) external pure {
        revert("Nile: no real JustLend rewards");
    }
}
