import handlebars from 'handlebars';
import { registerHelpers } from '../handlebars-helpers';

registerHelpers(handlebars);

export const doomsdayTargetsTemplate = handlebars.compile(`// SPDX-License-Identifier: GPL-2.0
pragma solidity ^0.8.0;

import {BaseTargetFunctions} from "@chimera/BaseTargetFunctions.sol";
import {BeforeAfter} from "../BeforeAfter.sol";
import {Properties} from "../Properties.sol";
// Chimera deps
import {vm} from "@chimera/Hevm.sol";

// Helpers
import {Panic} from "@recon/Panic.sol";

abstract contract DoomsdayTargets is
    BaseTargetFunctions,
    Properties
{
    /// Makes a handler have no side effects
    /// The fuzzer will call this anyway, and because it reverts it will be removed from shrinking
    /// Replace the "withGhosts" with "stateless" to make the code clean
    modifier stateless() {
        _;
        revert("stateless");
    }

    /// === LIVENESS / FUND LOCKING TESTS (Tier 10 — DOOM) ===
    /// Use stateless modifier + vm.snapshot/revertTo for side-effect-free checks.
    /// Pattern:
    ///   function doom_canWithdraw() public stateless {
    ///       uint256 snap = vm.snapshot();
    ///       address actor = _getActor();
    ///       uint256 position = protocol.balanceOf(actor);
    ///       if (position > 0 && !protocol.paused()) {
    ///           try protocol.withdraw(position, actor, actor) {}
    ///           catch { t(false, "DOOM: user with position cannot withdraw"); }
    ///       }
    ///       vm.revertTo(snap);
    ///   }
}`, { noEscape: true });
