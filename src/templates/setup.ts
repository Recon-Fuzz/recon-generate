import handlebars from 'handlebars';
import { registerHelpers } from './handlebars-helpers';

registerHelpers(handlebars);

export const setupTemplate = handlebars.compile(`// SPDX-License-Identifier: GPL-2.0
pragma solidity ^0.8.0;

// Chimera deps
import {BaseSetup} from "@chimera/BaseSetup.sol";
import {vm} from "@chimera/Hevm.sol";

// Managers
import {ActorManager} from "@recon/ActorManager.sol";
import {AssetManager} from "@recon/AssetManager.sol";

// Helpers
import {Utils} from "@recon/Utils.sol";

// Your deps
{{#each contracts}}
{{#if this.isLegacy}}import { I{{this.name}} } from "{{this.interfacePath}}";
{{else}}import { {{this.name}} } from "{{this.path}}";
{{/if}}
{{/each}}

abstract contract Setup is BaseSetup, ActorManager, AssetManager, Utils {
{{#each contracts}}
    {{#if this.isLegacy}}I{{this.name}}{{else}}{{this.name}}{{/if}} {{instanceName this.name}};
    {{#if this.isDynamic}}
    address[] {{instanceName this.name}}_s;
    {{/if}}
{{/each}}

    /// === Ghost: Setup-Minted Tokens === ///
    /// @dev Tracks tokens minted directly during setup (bypassing protocol accounting).
    /// Use _trackSetupMint() after every direct mint in setup().
    /// Properties checking supply invariants should offset by _ghost_setupMinted[token].
    mapping(address => uint256) internal _ghost_setupMinted;

    /// @dev Record a direct mint for ghost accounting. Call after each mint in setup().
    function _trackSetupMint(address token, uint256 amount) internal {
        _ghost_setupMinted[token] += amount;
    }

    /// === Setup === ///
    /// This contains all calls to be performed in the tester constructor, both for Echidna and Foundry
    function setup() internal virtual override {
{{#each contracts}}
{{#if this.constructorCallsHardcoded}}        // SKIPPED: {{this.name}} has hardcoded mainnet addresses called in constructor (will revert in test env)
        // {{instanceName this.name}} = new {{this.name}}(...);
{{else}}{{#if this.isLegacy}}{{#if this.constructorParams.length}}        // Constructor: ({{#each this.constructorParams}}{{this.type}} {{this.name}}{{#unless @last}}, {{/unless}}{{/each}})
{{#if (hasTupleParam this.constructorParams)}}        // {{instanceName this.name}} = I{{this.name}}(_deployLegacy("{{artifactKey this}}", ...)); // TODO: has struct param, fill in manually
{{else}}{{/if}}{{/if}}{{#unless (hasTupleParam this.constructorParams)}}        {{instanceName this.name}} = I{{this.name}}({{#if this.hasPayableFallback}}payable({{/if}}_deployLegacy("{{artifactKey this}}"{{#if this.constructorParams.length}}, abi.encode({{#each this.constructorParams}}{{defaultValue this.type this.internalType}} /* {{this.name}} */{{#unless @last}}, {{/unless}}{{/each}}){{/if}}){{#if this.hasPayableFallback}}){{/if}});
        // NOTE: _deployLegacy returns address(0) if constructor reverts. Guard in Properties.sol:
        //   if (address({{instanceName this.name}}) == address(0)) return;
{{/unless}}
{{else}}{{#if this.constructorParams.length}}        // Constructor: ({{#each this.constructorParams}}{{this.type}} {{this.name}}{{#unless @last}}, {{/unless}}{{/each}})
{{#if (hasTupleParam this.constructorParams)}}        // {{instanceName this.name}} = new {{this.name}}(...); // TODO: has struct param, fill in manually
{{else}}        {{instanceName this.name}} = new {{this.name}}({{#each this.constructorParams}}{{defaultValue this.type this.internalType}} /* {{this.name}} */{{#unless @last}}, {{/unless}}{{/each}});
{{/if}}{{else}}        {{instanceName this.name}} = new {{this.name}}();
{{/if}}
{{/if}}{{/if}}
{{#if this.isDynamic}}        {{instanceName this.name}}_s.push(address({{instanceName this.name}}));
{{/if}}
{{/each}}    }

    /// === Dynamic deploy helpers === ///
    {{#each contracts}}
    {{#if this.isDynamic}}
    function _getRandom{{pascal this.name}}(uint8 index) internal view returns (address) {
        return {{instanceName this.name}}_s[index % {{instanceName this.name}}_s.length];
    }

    {{/if}}
    {{/each}}
{{#if hasLegacy}}
    /// === Legacy deployment === ///
    /// @dev Deploy a pre-0.8 contract by artifact name (same format as deployCode).
    /// Override in CryticTester (BytecodeDeployer) and CryticToFoundry (deployCode).
    function _deployLegacy(string memory artifact) internal virtual returns (address);

    /// @dev Deploy a pre-0.8 contract with constructor arguments.
    function _deployLegacy(string memory artifact, bytes memory constructorArgs) internal virtual returns (address);

{{/if}}
    /// === MODIFIERS === ///
    /// Prank admin and actor

    modifier asAdmin {
        vm.prank(address(this));
        _;
    }

    modifier asActor {
        vm.prank(address(_getActor()));
        _;
    }
}
`, { noEscape: true });
