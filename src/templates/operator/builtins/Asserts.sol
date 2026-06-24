// SPDX-License-Identifier: MIT
pragma solidity ^0.8.0;

/// Operator port of chimera's `Asserts` (abstract) + its concrete impls. Unlike chimera — which keeps
/// `Asserts` abstract and picks an impl per harness (`CryticAsserts` emits `Log`+assert(false);
/// `FoundryAsserts` uses forge-std cheats) — the operator suite has exactly one runtime, so this is a
/// single CONCRETE implementation with the same surface:
///   t / eq / gt / gte / lt / lte / between(uint) / between(int) / precondition
///
/// On a failed comparator we emit `Log(reason)` (NOT chimera's `Log`): the operator's
/// `check_assertion` detects that event and surfaces the reason string as the runtime falsification
/// reason. We still `assert(false)` after the emit so the call also Panic(1)s (matching the fuzzer's
/// assertion-mode semantics). `precondition(bool)` clamps/skips by reverting the call WITHOUT
/// falsifying (a plain revert is benign in assertion mode), mirroring chimera's
/// `require`/`rvm.assume` precondition.
///
/// `BaseTargets` inherits this, so BOTH handler modules and property modules get the comparators.
contract Asserts {
    event Log(string reason);

    function gt(uint256 a, uint256 b, string memory reason) internal {
        if (!(a > b)) {
            emit Log(reason);
            assert(false);
        }
    }

    function gte(uint256 a, uint256 b, string memory reason) internal {
        if (!(a >= b)) {
            emit Log(reason);
            assert(false);
        }
    }

    function lt(uint256 a, uint256 b, string memory reason) internal {
        if (!(a < b)) {
            emit Log(reason);
            assert(false);
        }
    }

    function lte(uint256 a, uint256 b, string memory reason) internal {
        if (!(a <= b)) {
            emit Log(reason);
            assert(false);
        }
    }

    function eq(uint256 a, uint256 b, string memory reason) internal {
        if (!(a == b)) {
            emit Log(reason);
            assert(false);
        }
    }

    function t(bool b, string memory reason) internal {
        if (!b) {
            emit Log(reason);
            assert(false);
        }
    }

    function between(uint256 value, uint256 low, uint256 high) internal pure returns (uint256) {
        if (value < low || value > high) {
            uint256 ans = low + (value % (high - low + 1));
            return ans;
        }
        return value;
    }

    function between(int256 value, int256 low, int256 high) internal pure returns (int256) {
        if (value < low || value > high) {
            int256 range = high - low + 1;
            int256 clamped = (value - low) % (range);
            if (clamped < 0) clamped += range;
            int256 ans = low + clamped;
            return ans;
        }
        return value;
    }

    /// Clamp-as-precondition: skip (revert without falsifying) when the predicate doesn't hold.
    function precondition(bool p) internal pure {
        require(p);
    }
}
