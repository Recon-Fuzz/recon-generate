import handlebars from "handlebars";
import { registerHelpers } from "../handlebars-helpers";

registerHelpers(handlebars);

export const targetsTemplate = handlebars.compile(
  `// SPDX-License-Identifier: GPL-2.0
pragma solidity ^0.8.0;

import {BaseTargetFunctions} from "@chimera/BaseTargetFunctions.sol";
import {BeforeAfter} from "../BeforeAfter.sol";
import {Properties} from "../Properties.sol";
// Chimera deps
import {vm} from "@chimera/Hevm.sol";

// Helpers
import {Panic} from "@recon/Panic.sol";

import {SelectorStorage} from "../SelectorStorage.sol";

{{#if path}}{{#unless isLegacy}}import { {{pascal contractName}} } from "{{path}}";{{/unless}}{{/if}}
{{#each extraImports}}
import { {{this.name}} } from "{{this.path}}";
{{/each}}

abstract contract {{pascal contractName}}Targets is
    BaseTargetFunctions,
    Properties
{
    /// CUSTOM TARGET FUNCTIONS - Add your own target functions here ///


    /// AUTO GENERATED TARGET FUNCTIONS - WARNING: DO NOT DELETE OR MODIFY THIS LINE ///
{{#if constructorCallsHardcoded}}
    // SKIPPED: {{contractName}} cannot be deployed in test env (hardcoded mainnet addresses in constructor)
    // All target functions for this contract are commented out.
    // To enable, fix the hardcoded addresses and re-run recon-generate.
{{else}}
{{#each functions}}
{{functionDefinition this}}
{{/each}}
{{/if}}
}`,
  { noEscape: true }
);
