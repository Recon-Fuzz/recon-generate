import handlebars from 'handlebars';
import { registerHelpers } from './handlebars-helpers';

registerHelpers(handlebars);

export const cryticTesterTemplate = handlebars.compile(`// SPDX-License-Identifier: GPL-2.0
pragma solidity ^0.8.0;

import {CryticAsserts} from "@chimera/CryticAsserts.sol";

import {TargetFunctions} from "./TargetFunctions.sol";

// echidna . --contract {{cryticTesterName}} --config echidna{{#if suiteNameSuffix}}{{suiteNameSuffix}}{{/if}}.yaml --format text --workers 16 --test-limit 1000000
// medusa fuzz
contract {{cryticTesterName}} is TargetFunctions, CryticAsserts {
    constructor() payable {
        setup();
    }
}`, { noEscape: true });
