export const bytecodeDeployerTemplate = `// SPDX-License-Identifier: GPL-2.0
pragma solidity ^0.8.0;

/// @dev Helper for deploying pre-compiled bytecode via assembly CREATE.
/// Used in CryticTester to deploy pre-0.8 contracts without importing them.
/// Works in Echidna, Medusa, and Foundry (pure EVM, no cheatcodes).
abstract contract BytecodeDeployer {
    /// @dev Deploy creation bytecode (no constructor args)
    function _deployBytecode(bytes memory bytecode) internal returns (address deployed) {
        assembly {
            deployed := create(0, add(bytecode, 0x20), mload(bytecode))
        }
        require(deployed != address(0), "BytecodeDeployer: deploy failed");
    }

    /// @dev Deploy creation bytecode with ABI-encoded constructor arguments
    function _deployBytecodeWithArgs(
        bytes memory bytecode,
        bytes memory constructorArgs
    ) internal returns (address deployed) {
        bytes memory creationCode = abi.encodePacked(bytecode, constructorArgs);
        assembly {
            deployed := create(0, add(creationCode, 0x20), mload(creationCode))
        }
        require(deployed != address(0), "BytecodeDeployer: deploy failed");
    }
}
`;
