import handlebars from 'handlebars';
import { registerHelpers } from './handlebars-helpers';

registerHelpers(handlebars);

export const propertiesTemplate = handlebars.compile(`// SPDX-License-Identifier: GPL-2.0
pragma solidity ^0.8.0;

import {Asserts} from "@chimera/Asserts.sol";
import {BeforeAfter} from "./BeforeAfter.sol";

abstract contract Properties is BeforeAfter, Asserts {
    // === PROFIT ORACLE INFRASTRUCTURE (Tier 0) ===
    // mapping(address => mapping(address => uint256)) internal _initialBalances;
    // mapping(address => uint256) internal _initialETHBalances;
    // uint256 constant DUST_TOLERANCE_18 = 1000;
    // uint256 constant DUST_TOLERANCE_6 = 10;
    //
    // function _recordInitialBalances() internal { ... }
    // Call _recordInitialBalances() at end of setUp()

    // === ADMIN VALIDATION PATTERNS (Tier 7B — Negative) ===
    // For each admin setter: verify that setting to address(0) reverts
    // For each admin setter: verify that setting to msg.sender reverts (self-admin)
    // For each privileged setter: verify state effect (after setX(val), storage == val)
    //
    // Pattern:
    // function property_NEG_adminSetterZeroAddress() public {
    //     try protocol.setAdmin(address(0)) { t(false, "setAdmin(0) must revert"); }
    //     catch { /* expected */ }
    // }

    // === ACCESS CONTROL FALSE POSITIVE GUARD (PRIV Properties) ===
    // ActorManager always adds address(this) as the initial actor.
    // A target function (asActor) may assign address(this) as a privileged role,
    // making subsequent PRIV properties see a legitimate access — a false positive.
    //
    // REQUIRED pattern for every PRIV property:
    // function property_PRIV_XX_onlyHolderCanCall() public {
    //     if (address(target) == address(0)) return;         // not initialized
    //     address actor = _getActor();
    //     if (actor == target.getPrivilegedRole()) return;   // actor has the role, skip
    //     vm.prank(actor);
    //     try target.restrictedFunction() {
    //         t(false, "PRIV-XX: non-holder called restricted function");
    //     } catch {}
    // }

    // === CORE READ FAILURE PATTERN ===
    // When a core state-reading view function reverts, that IS the bug.
    // DO NOT use: try { getState() } catch { return true; }
    // DO use:     try { getState() } catch { t(false, "core read must not revert"); }

    // Tips:
    // - Use \`property_\` prefix for assertion-based properties (checked inline via trackOp)
    // - Use \`echidna_\` prefix for boolean properties (checked every call)
    // - Gate operation-specific properties on \`currentOperation == SelectorStorage.X\`
    // - For protocols with fixed-point math (WAD/RAY/uint192), add dust guards:
    //   e.g. \`if (amount > 1e15)\` to avoid rounding false positives
    // - For supply/accounting invariants, offset by _ghost_setupMinted[token] to exclude
    //   tokens minted directly during setup (not tracked by protocol accounting)

    // === ACTOR CONSISTENCY GUARD ===
    // Properties comparing per-actor before/after state MUST include this guard
    // as the first line. switchActor() between __before() and __after() invalidates
    // actor-level ghost comparisons.
    // Pattern:
    //   if (!_actorConsistent) return; // actor switched mid-call

    // === ADDRESS(0) GUARD ===
    // Properties reading state from a contract variable must guard against
    // uninitialized setup. Prevents false positives from incomplete wiring.
    // Note: _deployLegacy() returns address(0) if the constructor reverts.
    // Pattern:
    //   if (address(contractVar) == address(0)) return; // not initialized
    // Add one guard per contract variable at the TOP of every property.

    // === TOLERANCE DERIVATION ===
    // Properties with rounding tolerance (e.g., +1, +2) must be justified:
    // - Count rounding ops in the code path (each mulDiv adds +/-1 error)
    // - Guard degenerate inputs: if (x < 1000 || y == 0) return;
    // - Prefer relative + absolute: result <= expected + expected/1e6 + DUST
    // - For index-based accounting (Aave-style): always allow +1 wei per operation

    // === STALE vs LIVE VALUE CHECK ===
    // In protocols with lazy interest accrual, never compare:
    //   - A view function that projects to block.timestamp (live)
    //   - A stored struct field only updated on interaction (stale)
    // Both sides of a property assertion must use the same temporal reference.
    // Use getReserveNormalized*() instead of rd.variableBorrowIndex after time warps.

    // === DELEGATION / onBehalfOf TRACKING ===
    // When tracking net deposits/extractions, condition on the actual token sender:
    //   if (msg.sender == address(this)) { _netDeposited[asset] += amount; }
    // NOT on the onBehalfOf recipient. Fee recipients and untracked addresses
    // receiving shares should use <= (not ==) in conservation properties.
}`, { noEscape: true });
