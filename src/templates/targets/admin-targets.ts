import handlebars from "handlebars";
import { registerHelpers } from "../handlebars-helpers";

registerHelpers(handlebars);

export const adminTargetsTemplate = handlebars.compile(
  `// SPDX-License-Identifier: GPL-2.0
pragma solidity ^0.8.0;

import {BaseTargetFunctions} from "@chimera/BaseTargetFunctions.sol";
import {BeforeAfter} from "../BeforeAfter.sol";
import {Properties} from "../Properties.sol";
// Chimera deps
import {vm} from "@chimera/Hevm.sol";

// Helpers
import {Panic} from "@recon/Panic.sol";
{{#each extraImports}}
import { {{this.name}} } from "{{this.path}}";
{{/each}}

import {SelectorStorage} from "../SelectorStorage.sol";

/// @notice ADMIN target functions — these use asAdmin modifier and can trivially break invariants.
/// Review carefully: governance setters (pause, freeze, oracle changes) may cause false positives
/// in solvency/liveness properties. Consider removing targets not in scope for your audit.
abstract contract AdminTargets is
    BaseTargetFunctions,
    Properties
{
    /// CUSTOM TARGET FUNCTIONS - Add your own target functions here ///


    /// AUTO GENERATED TARGET FUNCTIONS - WARNING: DO NOT DELETE OR MODIFY THIS LINE ///
{{#each functions}}
{{functionDefinition this}}
{{/each}}

    /// === ADMIN VALIDATION NEGATIVE TESTS (v3.9) ===
    /// For each admin setter above, add zero-address and self-admin negative tests.
    /// Pattern:
    ///   function property_NEG_<contractName>_<functionName>_zeroAddr() public {
    ///       try <instance>.<functionName>(address(0)) {
    ///           t(false, "<functionName>(address(0)) must revert");
    ///       } catch { /* expected */ }
    ///   }
    /// Phase 3A will implement these based on the admin functions listed above.
}`,
  { noEscape: true }
);
