import handlebars from 'handlebars';
import { registerHelpers } from './handlebars-helpers';

registerHelpers(handlebars);

export const cryticToFoundryTemplate = handlebars.compile(`// SPDX-License-Identifier: GPL-2.0
pragma solidity ^0.8.0;

import {FoundryAsserts} from "@chimera/FoundryAsserts.sol";

import "forge-std/console2.sol";

import {Test} from "forge-std/Test.sol";
import {TargetFunctions} from "./TargetFunctions.sol";
import {Properties} from "./Properties.sol";
{{#if hasLegacy}}
import {LegacySafeCall} from "./helpers/LegacySafeCall.sol";
{{/if}}

// forge test --match-contract CryticToFoundry -vv
contract {{cryticToFoundryName}} is Test, Properties, TargetFunctions, FoundryAsserts{{#if hasLegacy}}, LegacySafeCall{{/if}} {
    function setUp() public {
        setup();

        targetContract(address(this));
    }
{{#if hasLegacy}}

    /// @dev Foundry path: deploy pre-0.8 contracts from compiled artifacts.
    /// deployCode reads bytecode from out/ at runtime — no generation step needed.
    function _deployLegacy(string memory artifact) internal override returns (address) {
        return deployCode(artifact);
    }

    function _deployLegacy(string memory artifact, bytes memory constructorArgs) internal override returns (address) {
        return deployCode(artifact, constructorArgs);
    }
{{/if}}

    // forge test --match-test test_crytic -vvv
    function test_crytic() public {
        // TODO: add failing property tests here for debugging
    }
}`, { noEscape: true });
