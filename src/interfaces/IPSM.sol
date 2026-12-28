// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.27;

interface IPSM {
    function sellGem(address usr, uint256 gemAmt) external;
    function buyGem(address usr, uint256 gemAmt) external;
    function tout() external view returns (uint256);
    function gemJoin() external view returns (address);
}

interface IGemJoin {
    function gem() external view returns (address);
}
