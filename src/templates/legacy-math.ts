export const legacyMathTemplate = `// SPDX-License-Identifier: GPL-2.0
pragma solidity ^0.8.0;

/// @dev Unchecked arithmetic that replicates pre-0.8 wrapping behavior,
/// plus overflow/underflow detection helpers for property testing.
library LegacyMath {
    // ---- Unchecked arithmetic (replicates pre-0.8 silent wrapping) ----

    function add(uint256 a, uint256 b) internal pure returns (uint256 result) {
        unchecked { result = a + b; }
    }

    function sub(uint256 a, uint256 b) internal pure returns (uint256 result) {
        unchecked { result = a - b; }
    }

    function mul(uint256 a, uint256 b) internal pure returns (uint256 result) {
        unchecked { result = a * b; }
    }

    function div(uint256 a, uint256 b) internal pure returns (uint256 result) {
        unchecked { result = a / b; }
    }

    // ---- Overflow / underflow detection ----

    /// @dev Returns true if a + b would overflow uint256.
    function addOverflows(uint256 a, uint256 b) internal pure returns (bool) {
        unchecked { return a + b < a; }
    }

    /// @dev Returns true if a - b would underflow uint256.
    function subUnderflows(uint256 a, uint256 b) internal pure returns (bool) {
        return b > a;
    }

    /// @dev Returns true if a * b would overflow uint256.
    function mulOverflows(uint256 a, uint256 b) internal pure returns (bool) {
        if (a == 0) return false;
        unchecked { return (a * b) / a != b; }
    }
}
`;
