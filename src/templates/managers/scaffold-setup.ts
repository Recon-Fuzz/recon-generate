import handlebars from 'handlebars';
import { registerHelpers } from '../handlebars-helpers';

registerHelpers(handlebars);

export const scaffoldSetupTemplate = handlebars.compile(`// SPDX-License-Identifier: GPL-2.0
pragma solidity ^0.8.0;

// Chimera deps
import {BaseSetup} from "@chimera/BaseSetup.sol";
import {vm} from "@chimera/Hevm.sol";

// Managers
import {ActorManager} from "@recon/ActorManager.sol";
import {AssetManager} from "@recon/AssetManager.sol";

// Helpers
import {Utils} from "@recon/Utils.sol";

// Contract Managers
{{#each managers}}
import { {{managerName}} } from "./managers/{{managerName}}.sol";
{{/each}}

// Singleton contract imports
{{#each singletons}}
{{#if file}}
import { {{name}} } from "{{file}}";
{{else}}
// TODO(LLM): import or create mock for {{name}}
// import { {{name}} } from "test/mocks/{{name}}.sol";
{{/if}}
{{/each}}

abstract contract Setup is
    BaseSetup,
    ActorManager,
    AssetManager,
    Utils{{#each managers}},
    {{managerName}}{{/each}}
{
    // === Singleton instances === //
{{#each singletons}}
    {{#if file}}
    {{name}} {{camelName}};
    {{else}}
    // {{name}} {{camelName}}; // TODO(LLM): uncomment after creating mock
    {{/if}}
{{/each}}

    /// === Setup === ///
    function setup() internal virtual override {
        // --- Actors --- //
{{#each actors}}
        _addActor(address(0x{{@index}}1)); // {{name}}
{{/each}}

        // --- Assets --- //
{{#each assets}}
        _newAsset({{decimals}}); // {{name}} ({{role}})
{{/each}}

        // --- Deploy singletons --- //
{{#each singletons}}
{{#if file}}
        {{camelName}} = new {{name}}({{ctorArgs}});
{{else}}
        // TODO(LLM): Deploy mock for {{name}}
        // {{camelName}} = new {{name}}();
{{/if}}
{{/each}}

        // --- Deploy initial managed instances --- //
{{#each managers}}
        _new{{contractName}}({{{unresolvedCallArgs unresolvedParams}}});
{{/each}}

        // --- Post-deploy wiring --- //
        // TODO(LLM): Add approvals, registrations, role grants, etc.
        // address[] memory approvals = new address[](N);
        // approvals[0] = address(someContract);
        // _finalizeAssetDeployment(_getActors(), approvals, type(uint88).max);
    }

    /// === MODIFIERS === ///

    modifier asAdmin {
        vm.startPrank(address(this));
        _;
        vm.stopPrank();
    }

    modifier asActor {
        vm.startPrank(address(_getActor()));
        _;
        vm.stopPrank();
    }
}
`, { noEscape: true });
