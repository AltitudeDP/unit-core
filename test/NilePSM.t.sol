// SPDX-License-Identifier: MIT
pragma solidity 0.8.27;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {NilePSM, NileUSDD} from "../scripts/nile/NileDependencies.sol";
import {MockTRONUSDT} from "./MockTRONUSDT.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

contract NoTransferUSDT is ERC20 {
    constructor() ERC20("Broken", "BAD") {}
    function transfer(address, uint256) public pure override returns (bool) { return false; }
}

contract NilePSMTest is Test {
    function testRejectsFalseWithoutTransfer() public {
        NoTransferUSDT gem = new NoTransferUSDT();
        NileUSDD usdd = new NileUSDD();
        NilePSM psm = new NilePSM(IERC20(address(gem)), usdd);
        usdd.mint(address(this), 50e18);
        usdd.approve(address(psm), 50e18);
        vm.expectRevert("USDT transfer failed");
        psm.buyGem(address(this), 50e6);
        assertEq(usdd.balanceOf(address(this)), 50e18);
    }
    function testRedeemFalseReturnUSDT() public {
        MockTRONUSDT gem = new MockTRONUSDT();
        NileUSDD usdd = new NileUSDD();
        NilePSM psm = new NilePSM(IERC20(address(gem)), usdd);
        gem.mint(address(this), 200e6);
        gem.approve(address(psm), 200e6);
        psm.sellGem(address(this), 200e6);
        usdd.approve(address(psm), 50e18);
        psm.buyGem(address(this), 50e6);
        assertEq(gem.balanceOf(address(this)), 50e6);
        assertEq(gem.balanceOf(address(psm)), 150e6);
        assertEq(usdd.balanceOf(address(this)), 150e18);
        assertEq(usdd.totalSupply(), 150e18);
    }
}
