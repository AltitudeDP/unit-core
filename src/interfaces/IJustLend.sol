// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.27;

interface ICErc20 {
    function mint(uint256 mintAmount) external returns (uint256);
    function redeemUnderlying(uint256 redeemAmount) external returns (uint256);
    function underlying() external view returns (address);
    function balanceOf(address owner) external view returns (uint256);
    function exchangeRateStored() external view returns (uint256);
}

interface IMultiMerkleDistributor {
    struct ClaimParam {
        uint256 merkleIndex;
        uint256 index;
        uint256[] amounts;
        bytes32[] merkleProof;
    }

    function multiClaim(ClaimParam[] calldata claims) external;
}
