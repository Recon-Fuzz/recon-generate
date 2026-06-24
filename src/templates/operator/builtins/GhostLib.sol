// SPDX-License-Identifier: GPL-2.0
pragma solidity ^0.8.0;

import {rvm} from "./Rvm.sol";

/// Typed sugar over the off-chain `bytes` ghost KV (`rvm.ghostGet/ghostSet`, a per-sequence
/// Rust-side map) so counters/canaries stay one-liners — no contract, no SSTORE. For exotic
/// types use the raw cheatcode with `abi.encode`/`abi.decode`.
///   GhostLib.incUint("total_deposited", amt);
///   if (GhostLib.getBool("claimedTwice")) ...
library GhostLib {
    // --- uint256 ---
    function getUint(string memory key) internal view returns (uint256) {
        bytes memory v = rvm.ghostGet(key);
        return v.length == 0 ? 0 : abi.decode(v, (uint256));
    }

    function setUint(string memory key, uint256 value) internal {
        rvm.ghostSet(key, abi.encode(value));
    }

    /// Counter convenience: `key += delta`, returns the new value.
    function incUint(string memory key, uint256 delta) internal returns (uint256 v) {
        v = getUint(key) + delta;
        setUint(key, v);
    }

    /// Counter convenience: `key -= delta` (reverts on underflow), returns the new value.
    function decUint(string memory key, uint256 delta) internal returns (uint256 v) {
        v = getUint(key) - delta;
        setUint(key, v);
    }

    // --- int256 (signed counters / deltas) ---
    function getInt(string memory key) internal view returns (int256) {
        bytes memory v = rvm.ghostGet(key);
        return v.length == 0 ? int256(0) : abi.decode(v, (int256));
    }

    function setInt(string memory key, int256 value) internal {
        rvm.ghostSet(key, abi.encode(value));
    }

    // --- bool (canaries) ---
    function getBool(string memory key) internal view returns (bool) {
        bytes memory v = rvm.ghostGet(key);
        return v.length == 0 ? false : abi.decode(v, (bool));
    }

    function setBool(string memory key, bool value) internal {
        rvm.ghostSet(key, abi.encode(value));
    }

    // --- address ---
    function getAddr(string memory key) internal view returns (address) {
        bytes memory v = rvm.ghostGet(key);
        return v.length == 0 ? address(0) : abi.decode(v, (address));
    }

    function setAddr(string memory key, address value) internal {
        rvm.ghostSet(key, abi.encode(value));
    }

    // --- bytes32 (roots / hashes / selectors) ---
    function getBytes32(string memory key) internal view returns (bytes32) {
        bytes memory v = rvm.ghostGet(key);
        return v.length == 0 ? bytes32(0) : abi.decode(v, (bytes32));
    }

    function setBytes32(string memory key, bytes32 value) internal {
        rvm.ghostSet(key, abi.encode(value));
    }
}
