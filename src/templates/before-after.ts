import handlebars from "handlebars";
import { registerHelpers } from "./handlebars-helpers";

registerHelpers(handlebars);

export const beforeAfterTemplate = handlebars.compile(
  `// SPDX-License-Identifier: GPL-2.0
pragma solidity ^0.8.0;

import {Setup} from "./Setup.sol";
import {SelectorStorage} from "./SelectorStorage.sol";

// ghost variables for tracking state variable values before and after function calls
abstract contract BeforeAfter is Setup {

   // Tracks which function selector is currently executing
    // Using bytes4 selector instead of enum to avoid 256 member limit
    bytes4 public currentOperation;

    struct Vars {
        uint256 __ignore__;
    }

    // === PROFIT ORACLE (Tier 0) ===
    // Uncomment and fill in setUp() to enable economic extraction detection
    // mapping(address => mapping(address => uint256)) internal _initialBalances;
    // mapping(address => uint256) internal _initialETHBalances;
    // mapping(address => mapping(address => uint256)) internal _initialProtocolBalances;
    //
    // function _recordInitialBalances() internal {
    //     address[] memory actors = _getActors();
    //     address[] memory tokens = _getAssets();
    //     for (uint256 a = 0; a < actors.length; a++) {
    //         for (uint256 t = 0; t < tokens.length; t++) {
    //             _initialBalances[actors[a]][tokens[t]] = IERC20(tokens[t]).balanceOf(actors[a]);
    //         }
    //         _initialETHBalances[actors[a]] = actors[a].balance;
    //     }
    // }

    Vars internal _before;
    Vars internal _after;

    // === ACTOR CONSISTENCY TRACKING ===
    // Prevents false positives when switchActor() is called between __before() and __after().
    // Properties comparing per-actor ghost state must check _actorConsistent before asserting.
    address internal _beforeActor;
    address internal _afterActor;
    bool internal _actorConsistent;

    modifier updateGhosts {
        currentOperation = bytes4(0); // Reset to prevent stale operation leaking
        _beforeActor = _getActor();
        __before();
        _;
        _afterActor = _getActor();
        __after();
        _actorConsistent = (_beforeActor == _afterActor);
    }


  // Sets currentOperation to the function selector before execution
    modifier trackOp(bytes4 op) {
        currentOperation = op;
        _beforeActor = _getActor();
        __before();
        _;
        _afterActor = _getActor();
        __after();
        _actorConsistent = (_beforeActor == _afterActor);
        currentOperation = bytes4(0); // Reset after use to prevent stale op in standalone property calls
    }

    function __before() internal {

    }

    function __after() internal {

    }
}`,
  { noEscape: true }
);
