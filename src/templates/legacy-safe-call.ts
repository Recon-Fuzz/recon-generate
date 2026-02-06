export const legacySafeCallTemplate = `// SPDX-License-Identifier: GPL-2.0
pragma solidity ^0.8.0;

/// @dev Enhanced low-level calling for pre-0.8 contracts with gas tracking and error decoding.
/// Pre-0.8 assert() uses the INVALID opcode (0xFE) which consumes all remaining gas.
/// Pre-0.8 reverts may not include error strings depending on compiler settings.
abstract contract LegacySafeCall {
    struct LegacyCallResult {
        bool success;
        bytes returnData;
        uint256 gasUsed;
    }

    /// @dev Call a legacy contract, tracking gas usage and capturing return data.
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

    /// @dev Static-call a legacy contract (view functions).
    function _legacyStaticCall(address target, bytes memory data) internal view returns (LegacyCallResult memory result) {
        uint256 gasBefore = gasleft();
        (result.success, result.returnData) = target.staticcall(data);
        result.gasUsed = gasBefore - gasleft();
    }

    /// @dev Decode a revert reason from legacy contract return data.
    /// Pre-0.8 contracts may return Error(string) or empty data.
    function _decodeLegacyRevert(bytes memory returnData) internal pure returns (string memory reason) {
        if (returnData.length == 0) {
            return "LegacySafeCall: empty revert data";
        }
        // Standard Error(string) selector: 0x08c379a0
        if (returnData.length >= 68) {
            bytes4 selector;
            assembly {
                selector := mload(add(returnData, 0x20))
            }
            if (selector == 0x08c379a0) {
                assembly {
                    // Skip selector (4 bytes) — ABI-decode the string
                    returnData := add(returnData, 4)
                }
                return abi.decode(returnData, (string));
            }
        }
        return "LegacySafeCall: non-standard revert data";
    }

    /// @dev Heuristic: detect if a failed call was a pre-0.8 assert() (INVALID opcode).
    /// INVALID consumes all remaining gas, so if gasUsed is very close to gasProvided
    /// (within a small margin for call overhead), it was likely an assert().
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
