// Operator-suite scaffold builders. Plain string templates (no handlebars) — minimal + readable.
// Produces the per-project files; the 10 framework files (Rvm/BaseTargets/Asserts/Utils/Panic/
// GhostLib/RegLib/Names/IERC20/IMockERC20) are vended verbatim from ./builtins into a deps/ subdir
// and imported relatively via ./deps/X — never generated here.
import { camel } from 'case';

const LICENSE = '// SPDX-License-Identifier: GPL-2.0';
const PRAGMA = 'pragma solidity ^0.8.0;';

export interface AbiParam {
    name?: string;
    type: string;
    internalType?: string;
    components?: AbiParam[];
}
export interface AbiFn {
    type: string;
    name?: string;
    inputs: AbiParam[];
    outputs?: AbiParam[];
    stateMutability?: string;
}
export interface OperatorContract {
    name: string; // e.g. "Foo"
    path: string; // import path, e.g. "src/Foo.sol"
    fns: AbiFn[]; // external/public non-view/pure functions to wrap
}

/** Safe camelCase instance name; prefix `_` if it collides with the type name. */
export function instanceName(name: string): string {
    const c = camel(name);
    return c === name ? `_${c}` : c;
}

function usableInternal(internalType: string): string {
    const parts = internalType.split(' ');
    return parts.length > 1 ? parts[1] : internalType;
}

/** Render a Solidity param/return type, adding `memory`/`calldata` where required. */
function solType(p: AbiParam): string {
    const it = p.internalType || p.type;
    if (p.type.indexOf('[') !== -1) {
        if (it.startsWith('struct ') || it.startsWith('enum ') || it.startsWith('contract ')) {
            return `${usableInternal(it)} calldata`;
        }
        return `${p.type} calldata`;
    }
    if (it.startsWith('struct ')) return `${usableInternal(it)} calldata`;
    if (it.startsWith('enum ') || it.startsWith('contract ')) return usableInternal(it);
    if (p.type === 'bytes' || p.type === 'string') return `${p.type} memory`;
    return it || p.type;
}

function argName(p: AbiParam, i: number): string {
    return p.name && p.name.trim() !== '' ? p.name : `arg${i}`;
}

/**
 * Disambiguate overloaded function names. The first overload (by ABI order) keeps the base name;
 * subsequent ones are suffixed `_full` (when there are exactly two) or `_2`, `_3`, … otherwise —
 * matching the hand-built scaffold (`governance_depositLQTY` / `governance_depositLQTY_full`).
 */
function handlerNames(fns: AbiFn[]): string[] {
    const counts = new Map<string, number>();
    for (const fn of fns) counts.set(fn.name!, (counts.get(fn.name!) || 0) + 1);
    const seen = new Map<string, number>();
    return fns.map((fn) => {
        const base = fn.name!;
        const total = counts.get(base)!;
        const idx = seen.get(base) || 0;
        seen.set(base, idx + 1);
        if (total <= 1 || idx === 0) return base;
        if (total === 2) return `${base}_full`;
        return `${base}_${idx + 1}`;
    });
}

/** Generated handler comment: only annotate clamp-worthy calls (those with args). */
function handlerComment(fn: AbiFn): string {
    return fn.inputs.length ? ' // TODO: clamp — see GUIDE "Clamping handlers"' : '';
}

/** One handler `<contract>_<fn>` wrapping a single external mutating function. */
function handler(instance: string, suffix: string, fn: AbiFn): string {
    const typedArgs = fn.inputs.map((p, i) => `${solType(p)} ${argName(p, i)}`).join(', ');
    const callArgs = fn.inputs.map((p, i) => argName(p, i)).join(', ');
    const payable = fn.stateMutability === 'payable';
    const mods = `public trackOp asActor${payable ? ' payable' : ''}`;
    const value = payable ? '{value: msg.value}' : '';
    return `    function ${instance}_${suffix}(${typedArgs}) ${mods} {
        ${instance}.${fn.name}${value}(${callArgs});${handlerComment(fn)}
    }`;
}

/** Default operator import header shared by every `*Targets.sol` and `Properties.sol`. */
function importHeader(): string {
    return `import {rvm} from "./deps/Rvm.sol";
import {BaseTargets} from "./deps/BaseTargets.sol"; // inherit: Asserts comparators + Utils error-checking + modifiers
import {GhostLib} from "./deps/GhostLib.sol"; // off-chain KV counters/canaries (incUint/getBool/...)
// Panic codes are STRING constants (Panic.arithmeticPanic == "Panic(17)"). Pair with the inherited
// \`checkError\` (from Utils, via BaseTargets) to assert a catch's revert reason:
//   try gov.foo() {} catch (bytes memory err) { t(!checkError(err, Panic.arithmeticPanic), "unexpected overflow"); }
import {Panic} from "./deps/Panic.sol";
// import {RegLib} from "./deps/RegLib.sol";  // growable address sets / dynamic deploy (pushAddr/pickAddr/atAddr)
// import {Names} from "./deps/Names.sol";    // pure label->address (e.g. permit signing: Names.pkOf("user2"))
// import {IMockERC20} from "./deps/IMockERC20.sol"; // typed asset access (is IERC20 + mock batch helpers): IMockERC20(rvm.getAsset()).fundAndApproveActors(...)`;
}

/** `<Contract>Targets.sol` — guarded self-deploy + one handler per external mutating function. */
export function targetsFile(c: OperatorContract): string {
    const inst = instanceName(c.name);
    const upper = c.name.toUpperCase();
    const names = handlerNames(c.fns);
    const handlers = c.fns.length
        ? c.fns.map((fn, i) => handler(inst, names[i], fn)).join('\n\n')
        : `    // No external mutating functions discovered for ${c.name}.`;
    return `${LICENSE}
${PRAGMA}

${importHeader()}

import {${c.name}} from "${c.path}";

/// ${upper} handler module — guarded self-deploy + one handler per external mutating function.
///
/// DEPLOY ORDER: this module must be deployed AFTER DepsTargets and any SUT module it depends on
/// (resolve those deps via rvm.getAddr("...")). The guard makes the constructor idempotent: deploy-in-place
/// re-resolves the already-registered ${c.name} instead of redeploying, so the operator can
/// redeploy this module (e.g. after editing a handler) without losing state.
contract ${c.name}Targets is BaseTargets {
    ${c.name} ${inst};

    constructor() asAdmin {
        if (rvm.getAddr("${c.name}") == address(0)) {
            ${inst} = new ${c.name}(/* TODO: constructor args — resolve deps via rvm.getAddr("...") */);
            rvm.register("${c.name}", address(${inst}));
            _setupActors(); // per-actor approvals for THIS contract
        } else {
            ${inst} = ${c.name}(rvm.getAddr("${c.name}"));
        }
    }

    /// Approvals OWNED BY THIS module (${c.name} is the spender). Re-callable for actors added late.
    /// TODO: approve the tokens each actor needs ${c.name} to pull.
    function _setupActors() internal {
        address[] memory actors = rvm.getActors();
        for (uint256 i; i < actors.length; i++) {
            // rvm.prank(actors[i]); IERC20(rvm.getAddr("<token>")).approve(address(${inst}), type(uint256).max);
        }
    }

    // ---- generated handlers: one per external/public mutating fn of ${c.name} ----
    // Each has the REAL signature from the ABI. Add clamping where raw fuzzer args need bounding
    // (e.g. amounts via \`between(...)\`, arrays via a registry) — see GUIDE "Clamping handlers".

${handlers}

    // ---- generic utility handler ----

    /// Time only advances via actions. Many flows are time-gated, so the fuzzer MUST be able to
    /// move time. Keep this handler.
    /// NOTE: without a time handler the suite stalls — time-gated calls never become reachable and
    /// coverage flatlines.
    function warp_forward(uint256 secs) public {
        rvm.warp(block.timestamp + (secs % (7 days * 4 + 1)));
    }
}
`;
}

/** `DepsTargets.sol` — dependency/mock deployer stub (no handlers). */
export function depsTargetsFile(): string {
    return `${LICENSE}
${PRAGMA}

${importHeader()}

// Import your mock contracts here. \`recon-generate --mock\` can generate mock skeletons from an ABI
// when you don't already have them:
// import {MockERC20} from "test/mocks/MockERC20.sol";

/// DEPENDENCY DEPLOYER (no handlers).
///
/// This module deploys the mock/external dependencies that the SUT contracts need, BEFORE any SUT
/// module is deployed. The scaffolder CANNOT know what your mocks are, so this is a stub: fill it in
/// by reading the constructors of your SUT contracts and deploying a mock for each dependency.
///
/// CONTRACT: every dependency you deploy here MUST be registered under a stable LABEL with
/// \`rvm.register("label", addr)\` so the SUT modules can resolve it later via \`rvm.getAddr("label")\`.
/// Mint balances to \`rvm.getActors()\` so actors can actually call the SUT.
///
/// IMPORTANT: this module must \`new\`-instantiate its mocks — do NOT make DepsTargets \`is <some mock
/// deployer>\` or inherit a forge-std \`Test\`-based helper. Inheriting a Test-based contract drags a
/// plain \`Vm vm\` into scope, which shadows the operator \`rvm\` handle and silently breaks the
/// cheatcodes. \`new MockX(...)\` keeps DepsTargets clean.
contract DepsTargets is BaseTargets {
    constructor() asAdmin {
        // Pattern (deploy → register → mint to actors):
        //
        //   MockERC20 token = new MockERC20("Token", "TKN", 18);
        //   rvm.register("token", address(token));
        //   address[] memory actors = rvm.getActors();
        //   for (uint256 i; i < actors.length; i++) { token.mint(actors[i], 1e30); }
        //
        // Repeat for each dependency the SUT constructors require, registering each under a stable
        // label.
        //
        // ALTERNATIVE: use the operator's built-in asset registry instead of hand-rolled ERC20s:
        //         address token = rvm.newAsset("token", 18);   // auto-registered + getAddr-resolvable
        //       Pick ONE approach and be consistent.
        //
        // The scaffolder can't know your mocks — this is the one file you must author from scratch.
    }
}
`;
}

/** `GhostVars.sol` — before/after snapshot stub implementing IGhost. */
export function ghostVarsFile(): string {
    return `${LICENSE}
${PRAGMA}

import {rvm} from "./deps/Rvm.sol";
import {IGhost} from "./deps/BaseTargets.sol";
// import {GhostLib} from "./deps/GhostLib.sol"; // alternative: off-chain KV snapshots (no SSTORE layout)

// Import the SUT types you snapshot to read pre/post state, e.g.:
// import {SomeContract} from "src/SomeContract.sol";

/// GHOST SNAPSHOT module — implements IGhost. The \`trackOp\` modifier (on every handler) calls
/// \`__before()\` BEFORE the action and \`__after()\` AFTER it, for every registered ghost. Properties
/// read \`_before\`/\`_after\` to assert deltas.
///
/// REGISTRATION (required — a ghost only fires once registered): after deploying this contract,
/// register it with the operator via the \`register_ghost\` tool (MCP) so it appears in \`rvm.ghosts()\`.
/// Until then \`trackOp\` is a no-op.
///
/// SHAPE: \`Vars\` holds the snapshot fields ONCE (NOT before*/after*). Keep two instances \`_before\`
/// and \`_after\`, and write through a storage POINTER in \`__snapshot(Vars storage v)\` — one write
/// path, no before/after duplication. \`Vars\` is SCALARS ONLY: a public struct can't contain a
/// mapping. For per-key state, declare separate \`before*\`/\`after*\` public mappings OUTSIDE \`Vars\`
/// (see the commented block below).
contract GhostVars is IGhost {
    /// Scalar snapshot fields your properties compare (one set — NOT beforeX/afterX).
    struct Vars {
        // uint256 totalSupply;
    }

    Vars public _before; // public -> free auto-getter (works because Vars has no mapping)
    Vars public _after;

    function __before() external { __snapshot(_before); /* _snapMappings(true);  // if you add mappings */ }
    function __after()  external { __snapshot(_after);  /* _snapMappings(false); */ }

    /// ONE write path: snapshot into whichever instance is passed by pointer. No \`isBefore\` branching.
    function __snapshot(Vars storage v) internal {
        // SomeContract sut = SomeContract(rvm.getAddr("SomeContract"));
        // v.totalSupply = sut.totalSupply();
        v; // remove once you snapshot a field
    }

    // --- PER-KEY state (mappings) ---
    // A mapping can't live in \`Vars\` (public struct) and there's no single pointer for a group of
    // standalone mappings, so declare separate before*/after* public mappings here and snapshot them
    // with a bool-flagged helper called from __before/__after:
    //   mapping(address => uint256) public beforeBal;
    //   mapping(address => uint256) public afterBal;
    //   function _snapMappings(bool isBefore) internal {
    //       address[] memory us = rvm.getActors();
    //       for (uint256 i; i < us.length; i++) {
    //           uint256 bal = SomeContract(rvm.getAddr("SomeContract")).balanceOf(us[i]);
    //           if (isBefore) beforeBal[us[i]] = bal; else afterBal[us[i]] = bal;
    //       }
    //   }
}
`;
}

/** `Properties.sol` — invariant + optimization stub. */
export function propertiesFile(): string {
    return `${LICENSE}
${PRAGMA}

${importHeader()}

import {GhostVars} from "./GhostVars.sol";

/// PROPERTIES module. Inherits BaseTargets, so it has the full comparator surface
/// (t/eq/gt/gte/lt/lte/between/precondition). Resolve the SUT and GhostVars BY LABEL via
/// \`rvm.getAddr(...)\` — there is no central Resolve.
///
/// Two kinds of property the operator understands:
///   - \`property_*() public\`              -> a boolean invariant. Failing a comparator (Panic(1))
///                                           falsifies it. A plain revert is benign (assertion mode).
///   - \`optimize_*() public returns(int256)\` -> an optimization target; the operator maximizes the
///                                           returned value (used to drive worst-case search).
///
/// Properties are run by the operator as part of the action set; you do NOT add modifiers here.
///
/// The stubs below are EXAMPLES. Generate real, named properties with
/// \`recon-generate operator property <Name>\` (emits a \`property_<Name>\` / \`optimize_<Name>\` skeleton).
contract Properties is BaseTargets {
    // ---- resolver helpers (resolve peers BY LABEL; no central Resolve) ----
    // Resolve each SUT contract by the label its Targets module registered, e.g.:
    //   function _sut() internal view returns (SomeContract) {
    //       return SomeContract(rvm.getAddr("SomeContract"));
    //   }

    function _ghost() internal view returns (GhostVars) {
        return GhostVars(rvm.getAddr("GhostVars"));
    }

    /// Example boolean invariant. Replace with a real one named after the property it checks.
    function property_example() public {
        // TODO: read SUT/ghost state by label and assert an invariant, e.g.
        //   eq(actual, expected, "invariant violated");
    }

    /// Example optimization target. The operator maximizes the returned value.
    function optimize_example() public returns (int256) {
        // TODO: return the metric to maximize (worst-case search). Return 0 until implemented.
        return 0;
    }
}
`;
}

/** `<Name>.sol` — a standalone named property module (from `operator property <Name>`). */
export function propertyFile(name: string): string {
    const lower = camel(name);
    return `${LICENSE}
${PRAGMA}

${importHeader()}

import {GhostVars} from "./GhostVars.sol";

/// ${name} property module. Inherits BaseTargets for the comparator surface
/// (t/eq/gt/gte/lt/lte/between/precondition). Resolve the SUT + GhostVars BY LABEL via
/// \`rvm.getAddr(...)\` — there is no central Resolve.
contract ${name} is BaseTargets {
    // ---- resolver helpers (resolve peers BY LABEL; no central Resolve) ----
    // function _sut() internal view returns (SomeContract) {
    //     return SomeContract(rvm.getAddr("SomeContract"));
    // }

    function _ghost() internal view returns (GhostVars) {
        return GhostVars(rvm.getAddr("GhostVars"));
    }

    /// Boolean invariant. Failing a comparator (Panic(1)) falsifies it; a plain revert is benign.
    function property_${lower}() public {
        // TODO: read SUT/ghost state by label and assert the invariant, e.g.
        //   eq(actual, expected, "${lower} violated");
    }

    /// Optimization target. The operator maximizes the returned value.
    function optimize_${lower}() public returns (int256) {
        // TODO: return the metric to maximize (worst-case search). Return 0 until implemented.
        return 0;
    }
}
`;
}

/** The 10 framework files vended verbatim into the output's deps/ subdir. */
export const FRAMEWORK_FILES = [
    'Rvm.sol',
    'BaseTargets.sol',
    'Asserts.sol',
    'Utils.sol',
    'Panic.sol',
    'GhostLib.sol',
    'RegLib.sol',
    'Names.sol',
    'IERC20.sol',
    'IMockERC20.sol',
];
