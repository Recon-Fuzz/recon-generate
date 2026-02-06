export const legacyBytecodesTemplate = `// SPDX-License-Identifier: GPL-2.0
// AUTO-GENERATED placeholder — will be overwritten by ./script/generate-legacy-bytecodes.sh
// Run: make build (or: forge build --skip test --skip script && ./script/generate-legacy-bytecodes.sh)
pragma solidity ^0.8.0;

library LegacyBytecodes {
    function get(string memory artifact) internal pure returns (bytes memory) {
        revert(string(abi.encodePacked("LegacyBytecodes: run generate-legacy-bytecodes.sh first. Requested: ", artifact)));
    }
}
`;
