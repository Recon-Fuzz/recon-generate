export const overflowDetectorTemplate = `// SPDX-License-Identifier: GPL-2.0
pragma solidity ^0.8.0;

import {LegacyMath} from "./LegacyMath.sol";

/// @dev Boolean assertion helpers for detecting overflow/underflow in pre-0.8 contracts.
/// Designed for use with Chimera's t() assertion: t(OverflowDetector.noOverflow(a, b), "overflow");
library OverflowDetector {
    /// @dev Returns true if a + b does NOT overflow.
    function noOverflow(uint256 a, uint256 b) internal pure returns (bool) {
        return !LegacyMath.addOverflows(a, b);
    }

    /// @dev Returns true if a - b does NOT underflow.
    function noUnderflow(uint256 a, uint256 b) internal pure returns (bool) {
        return !LegacyMath.subUnderflows(a, b);
    }

    /// @dev Returns true if a * b does NOT overflow.
    function noMulOverflow(uint256 a, uint256 b) internal pure returns (bool) {
        return !LegacyMath.mulOverflows(a, b);
    }

    /// @dev Returns true if a + b == expectedSum (i.e. addition was conserved, no wrap).
    function conserved(uint256 a, uint256 b, uint256 expectedSum) internal pure returns (bool) {
        return LegacyMath.add(a, b) == expectedSum && !LegacyMath.addOverflows(a, b);
    }

    /// @dev Returns true if after_ >= before_ (monotonically non-decreasing).
    function monotonic(uint256 before_, uint256 after_) internal pure returns (bool) {
        return after_ >= before_;
    }
}
`;
