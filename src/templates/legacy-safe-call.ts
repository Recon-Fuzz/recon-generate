export const legacySafeCallTemplate = `// SPDX-License-Identifier: GPL-2.0
pragma solidity ^0.8.0;

/// @title LegacySafeCall — Detect pre-0.8 assert() failures vs require() reverts
///
/// @notice WHY THIS EXISTS:
/// Pre-0.8 assert() compiles to the INVALID opcode (0xFE), which:
///   1. Consumes ALL remaining gas (no refund)
///   2. Returns EMPTY revert data (no error message)
///
/// Pre-0.8 require() compiles to REVERT, which:
///   1. Refunds remaining gas
///   2. May include an Error(string) message
///
/// With normal try/catch, both look the same — you can't tell them apart.
/// This matters for security: assert() means the contract's OWN invariant
/// was violated (critical finding), while require() is normal input validation.
///
/// @dev Usage in TargetFunctions.sol:
///
///   // Instead of: try pair.swap(a, b, to, "") { ... } catch { ... }
///   // Use _legacyCall when you need to distinguish assert from require:
///
///   uint256 gasBefore = gasleft();
///   LegacyCallResult memory result = _legacyCall(
///       address(pair),
///       abi.encodeCall(pair.swap, (a, b, to, ""))
///   );
///
///   if (!result.success) {
///       if (_isLegacyAssert(result, gasBefore)) {
///           // Contract's own invariant failed — CRITICAL finding
///           t(false, "assert() triggered: internal invariant violated");
///       }
///       // else: normal require(), expected behavior
///   }
abstract contract LegacySafeCall {
    struct LegacyCallResult {
        bool success;
        bytes returnData;
        uint256 gasUsed;
    }

    /// @dev Call a legacy contract, tracking gas to detect assert() vs require().
    function _legacyCall(address target, bytes memory data) internal returns (LegacyCallResult memory result) {
        uint256 gasBefore = gasleft();
        (result.success, result.returnData) = target.call(data);
        result.gasUsed = gasBefore - gasleft();
    }

    /// @dev Call a legacy contract with ETH value.
    function _legacyCallValue(address target, bytes memory data, uint256 value) internal returns (LegacyCallResult memory result) {
        uint256 gasBefore = gasleft();
        (result.success, result.returnData) = target.call{value: value}(data);
        result.gasUsed = gasBefore - gasleft();
    }

    /// @dev Heuristic: was this failure a pre-0.8 assert() (INVALID opcode)?
    /// INVALID consumes all remaining gas and returns no data.
    /// If gasUsed >= 98% of gasProvided and returnData is empty, it was likely assert().
    /// @param result The call result from _legacyCall.
    /// @param gasProvided The gasleft() value measured BEFORE the call.
    function _isLegacyAssert(LegacyCallResult memory result, uint256 gasProvided) internal pure returns (bool) {
        if (result.success) return false;
        if (result.returnData.length > 0) return false;
        // Assert burns all gas; allow 2% margin for call overhead
        return result.gasUsed >= (gasProvided * 98) / 100;
    }
}
`;
