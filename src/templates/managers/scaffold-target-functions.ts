import handlebars from 'handlebars';
import { registerHelpers } from '../handlebars-helpers';

registerHelpers(handlebars);

export const scaffoldTargetFunctionsTemplate = handlebars.compile(`// SPDX-License-Identifier: GPL-2.0
pragma solidity ^0.8.0;

// Chimera deps
import {vm} from "@chimera/Hevm.sol";

// Helpers
import {Panic} from "@recon/Panic.sol";

import {SelectorStorage} from "./SelectorStorage.sol";

// Targets
import {ContractManagersTargets} from "./targets/ContractManagersTargets.sol";
import {DoomsdayTargets} from "./targets/DoomsdayTargets.sol";
import {ManagersTargets} from "./targets/ManagersTargets.sol";
{{#each mocks}}
import { {{mockName}}Targets } from "./targets/{{mockName}}Targets.sol";
{{/each}}
{{#each managedTargets}}
import { {{pascal name}}Targets } from "./targets/{{pascal name}}Targets.sol";
{{/each}}

abstract contract TargetFunctions is
    ContractManagersTargets,
    DoomsdayTargets,
    ManagersTargets{{#each mocks}},
    {{mockName}}Targets{{/each}}{{#each managedTargets}},
    {{pascal name}}Targets{{/each}}
{
    /// CUSTOM TARGET FUNCTIONS - Add your own target functions here ///


    /// AUTO GENERATED TARGET FUNCTIONS - WARNING: DO NOT DELETE OR MODIFY THIS LINE ///
}
`, { noEscape: true });
