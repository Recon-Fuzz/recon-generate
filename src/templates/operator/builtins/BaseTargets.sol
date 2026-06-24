// SPDX-License-Identifier: GPL-2.0
pragma solidity ^0.8.0;

import {rvm} from "./Rvm.sol";
import {Asserts} from "./Asserts.sol";
import {Utils} from "./Utils.sol";

/// Every registered ghost CONTRACT implements this.
interface IGhost {
    function __before() external;
    function __after() external;
}

/// Generic shared base for every suite module (handlers, properties). Framework-only: it knows NOTHING
/// about the SUT — project-specific label accessors live in the project's `GovBase`. No state, no
/// constructor — modules deploy + wire each other BY LABEL (see `rvm.getAddr`). Inherits `Asserts` so
/// BOTH handlers and properties (which inherit this via the project base) get the comparator surface
/// (`t/eq/gt/gte/lt/lte/between/precondition`) with reason strings, and `Utils` for revert/error
/// checking (`checkError`/`_getRevertMsg`/`_getPanicCode`, paired with the `Panic` codes). Modifiers (all cheatcode-backed):
///   - `trackOp`  — marks a tracked fuzz-action: takes before/after ghost snapshots (`rvm.ghosts()`)
///     atomically around the action. The op itself (`rvm.currentOp()`/`currentTarget()`) is set by
///     the operator (the dispatcher) — no `SelectorStorage`/argument needed.
///   - `asActor`  — body runs as the operator's currently-selected actor.
///   - `asAdmin`  — body runs as the `deployer` actor (owner of everything the suite deploys).
///     Also use on a module's `constructor` to deploy + init the SUT as the deployer.
abstract contract BaseTargets is Asserts, Utils {
    modifier trackOp() {
        address[] memory g = rvm.ghosts();
        for (uint256 i; i < g.length; i++) IGhost(g[i]).__before();
        _;
        for (uint256 i; i < g.length; i++) IGhost(g[i]).__after();
    }

    modifier asActor() {
        rvm.startPrank(rvm.getActor());
        _;
        rvm.stopPrank();
    }

    modifier asAdmin() {
        rvm.startPrank(rvm.getActor("deployer"));
        _;
        rvm.stopPrank();
    }
}
