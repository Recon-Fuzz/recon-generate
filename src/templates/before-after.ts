import handlebars from "handlebars";
import { registerHelpers } from "./handlebars-helpers";

registerHelpers(handlebars);

export const beforeAfterTemplate = handlebars.compile(
  `// SPDX-License-Identifier: GPL-2.0
pragma solidity ^0.8.0;

import {Setup} from "./Setup.sol";

// ghost variables for tracking state variable values before and after function calls
abstract contract BeforeAfter is Setup {

 // Operation types - one per target function for precise property assertions
    enum OpType {
        NONE{{#each functions}},
        {{scream contractName}}_{{scream abi.name}}{{/each}}
    }

    // Tracks which function is currently executing
    OpType public currentOperation;

    struct Vars {
        uint256 __ignore__;
    }

    Vars internal _before;
    Vars internal _after;

    modifier updateGhosts {
        __before();
        _;
        __after();
    }


    // Like updateGhosts, but also tracks which operation is running
    modifier trackOp(OpType op) {
        currentOperation = op;
        __before();
        _;
        __after();
    }

    function __before() internal {

    }

    function __after() internal {

    }
}`,
  { noEscape: true }
);
