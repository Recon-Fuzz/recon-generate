// SPDX-License-Identifier: MIT
pragma solidity ^0.8.0;
library Names {
    uint256 internal constant N  = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
    uint256 internal constant GX = 0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798;
    function pkOf(string memory label) internal pure returns (uint256) {
        return (uint256(keccak256(bytes(label))) % (N - 1)) + 1;
    }
    function addrOf(string memory label) internal pure returns (address) {
        uint256 pk = pkOf(label);
        return ecrecover(bytes32(0), 27, bytes32(GX), bytes32(mulmod(pk, GX, N)));
    }
}
