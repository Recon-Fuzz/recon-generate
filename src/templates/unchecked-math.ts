export const uncheckedMathTemplate = `// SPDX-License-Identifier: GPL-2.0
pragma solidity ^0.8.0;

/// @title UncheckedMath — Overflow-safe property helpers for pre-0.8 contracts
///
/// @notice WHY THIS EXISTS:
/// In a 0.8+ harness, if you compute \`a + b\` and it overflows, your property
/// function REVERTS. The fuzzer sees a revert (not an assertion failure) and
/// moves on silently. The overflow bug is never reported.
///
/// These helpers use \`unchecked\` blocks so they NEVER revert — they return
/// booleans for use with Chimera's \`t()\`, letting you actually detect and
/// report overflows that a pre-0.8 contract would silently wrap on.
///
/// @dev Usage in Properties.sol or TargetFunctions.sol:
///   import {UncheckedMath} from "./helpers/UncheckedMath.sol";
///
///   // Detect overflow the fuzzer would otherwise miss
///   t(UncheckedMath.addDoesNotOverflow(supply, amount), "supply + amount overflows");
///
///   // Verify a state transition didn't wrap
///   t(UncheckedMath.increasedBy(_before.balance, _after.balance, amount), "balance wrap");
///
///   // Verify a transfer conserved value (no overflow on either side)
///   t(UncheckedMath.transferConserved(
///       _before.senderBal, _after.senderBal,
///       _before.receiverBal, _after.receiverBal
///   ), "transfer not conserved");
library UncheckedMath {
    // =========================================================================
    // Overflow / underflow detection — returns booleans, never reverts
    // =========================================================================

    /// @dev Returns true if a + b does NOT overflow uint256.
    function addDoesNotOverflow(uint256 a, uint256 b) internal pure returns (bool) {
        unchecked { return a + b >= a; }
    }

    /// @dev Returns true if a - b does NOT underflow uint256.
    function subDoesNotUnderflow(uint256 a, uint256 b) internal pure returns (bool) {
        return a >= b;
    }

    /// @dev Returns true if a * b does NOT overflow uint256.
    function mulDoesNotOverflow(uint256 a, uint256 b) internal pure returns (bool) {
        if (a == 0) return true;
        unchecked { return (a * b) / a == b; }
    }

    // =========================================================================
    // State transition checks — designed for __before() / __after() ghost vars
    // =========================================================================

    /// @dev True if value increased by exactly \`delta\` without wrapping.
    /// Use after mint/deposit: t(increasedBy(_before.supply, _after.supply, mintAmount), "...");
    function increasedBy(uint256 before_, uint256 after_, uint256 delta) internal pure returns (bool) {
        unchecked { return after_ >= before_ && after_ - before_ == delta; }
    }

    /// @dev True if value decreased by exactly \`delta\` without wrapping.
    /// Use after burn/withdraw: t(decreasedBy(_before.supply, _after.supply, burnAmount), "...");
    function decreasedBy(uint256 before_, uint256 after_, uint256 delta) internal pure returns (bool) {
        unchecked { return before_ >= after_ && before_ - after_ == delta; }
    }

    /// @dev True if value did not decrease (monotonically non-decreasing).
    /// Catches underflow wraps where a subtraction caused a value to jump to near-max.
    function didNotDecrease(uint256 before_, uint256 after_) internal pure returns (bool) {
        return after_ >= before_;
    }

    /// @dev True if value did not increase (monotonically non-increasing).
    /// Catches overflow wraps where an addition caused a value to jump to near-zero.
    function didNotIncrease(uint256 before_, uint256 after_) internal pure returns (bool) {
        return after_ <= before_;
    }

    /// @dev True if a transfer conserved total value (no overflow on either side).
    /// Sender must not have gained (underflow wrap), receiver must not have lost (overflow wrap),
    /// and the amounts must match.
    function transferConserved(
        uint256 senderBefore,
        uint256 senderAfter,
        uint256 receiverBefore,
        uint256 receiverAfter
    ) internal pure returns (bool) {
        if (senderAfter > senderBefore) return false;   // sender gained = underflow wrap
        if (receiverAfter < receiverBefore) return false; // receiver lost = overflow wrap
        unchecked {
            return (senderBefore - senderAfter) == (receiverAfter - receiverBefore);
        }
    }

    // =========================================================================
    // Wrapping arithmetic — compute what a pre-0.8 contract would compute
    // =========================================================================

    /// @dev a + b with pre-0.8 wrapping (no revert on overflow).
    function wrappingAdd(uint256 a, uint256 b) internal pure returns (uint256) {
        unchecked { return a + b; }
    }

    /// @dev a - b with pre-0.8 wrapping (no revert on underflow).
    function wrappingSub(uint256 a, uint256 b) internal pure returns (uint256) {
        unchecked { return a - b; }
    }

    /// @dev a * b with pre-0.8 wrapping (no revert on overflow).
    function wrappingMul(uint256 a, uint256 b) internal pure returns (uint256) {
        unchecked { return a * b; }
    }
}
`;
