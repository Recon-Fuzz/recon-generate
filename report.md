# Legacy Support Branch Report

**Branch:** `feat/pre-08-legacy-support`
**Base:** `main`
**Commits:** 8
**Files changed:** 25 (+1,379 / -38 lines)

---

## Overview

This branch adds full support for fuzzing pre-0.8 Solidity contracts (pragma `0.4.x`–`0.7.x`) within the Recon Chimera harness framework. The core challenge: Chimera harnesses compile under Solidity `>=0.8`, but many major DeFi protocols (UniswapV2, Compound, MakerDAO, etc.) were written in earlier Solidity versions. These versions are import-incompatible with 0.8+ and have fundamentally different overflow/assert semantics.

The solution is a **compilation boundary pattern** — interfaces bridge the type system, bytecode deployment bridges the runtime — plus semantic helpers that let property authors reason about pre-0.8 behaviors from a 0.8+ harness.

---

## Commit-by-Commit Changelog

### 1. `2a665ef` — feat: add pre-0.8 Solidity contract support

**The foundational commit.** Establishes the entire legacy contract architecture.

#### What it does

- **Pragma detection** (`isPre08Contract`): Regex-matches `pragma solidity .*0.[4-7]` in each contract's source to flag it as legacy.
- **Interface generation** (`generateInterface`): For each legacy contract, reads the ABI from its Foundry artifact, writes it to a temp file, runs `cast interface --name "I<ContractName>" <abiFile>` to produce a 0.8-compatible interface. Strips SPDX/pragma lines from cast output and prepends `pragma solidity ^0.8.0`.
- **Type system**: Adds `isLegacy` and `interfacePath` fields to `ContractMetadata`.

#### Generated files

| File | Purpose |
|------|---------|
| `BytecodeDeployer.sol` | Abstract contract using inline assembly `CREATE` opcode — works on Echidna, Medusa, and Foundry without cheatcodes |
| `LegacyBytecodes.sol` | Placeholder library with a helpful error telling users to run the generation script |
| `generate-legacy-bytecodes.sh` | Shell script that extracts creation bytecodes from Foundry artifacts and generates the real `LegacyBytecodes.sol` with a keccak256 hash dispatch table |
| `Makefile` | Orchestrates two-pass build (`src/` first, then harness), plus `echidna`/`medusa`/`foundry` targets |

#### Template changes

- **Setup.sol**: Legacy contracts are declared as interface types (`IFoo`) and deployed via `_deployLegacy("Filename.sol:ContractName")` instead of `new Foo()`.
- **CryticTester**: Inherits `BytecodeDeployer`, overrides `_deployLegacy` to use `LegacyBytecodes.get()` + `_deployBytecode()`.
- **CryticToFoundry**: Overrides `_deployLegacy` to use Foundry's `deployCode()` cheatcode.
- **Targets**: Suppresses direct import of legacy source files to avoid pragma conflicts.

#### Why

Without this, any project containing pre-0.8 contracts simply cannot be fuzzed with Chimera. The compilation boundary pattern lets the harness interact with legacy contracts through type-safe interfaces while deploying them from pre-compiled bytecode — zero source-level coupling.

#### Notable details

- The artifact key format `"Filename.sol:ContractName"` matches Foundry's `deployCode()` convention, so CryticTester and CryticToFoundry use the same deployment string.
- The shell script requires bash 4+ (for `declare -A` associative arrays).
- Non-invasive: when no pre-0.8 contracts are detected, output is identical to before this branch.

---

### 2. `00768ed` — fix: handle failed interface generation and minor legacy template issues

**Defensive fixes for edge cases in the initial implementation.**

#### What it does

- **Graceful fallback**: When `generateInterface()` returns `null` (cast failure, empty ABI, abstract contract, etc.), the contract's `isLegacy` flag is set back to `false` so it falls through to direct import. Prevents `import "undefined"` in Setup.sol.
- **Skip list**: Adds `generate-legacy-bytecodes.sh` to the re-run skip list so user customizations aren't overwritten.
- **SPDX license**: Adds missing `// SPDX-License-Identifier: GPL-2.0` to the `LegacyBytecodes.sol` placeholder, eliminating a compiler warning.

#### Why

Interface generation can fail for various real-world reasons: malformed ABIs, abstract contracts with no deployable bytecode, `cast interface` bugs on exotic function signatures. The system must degrade gracefully rather than produce broken Solidity that confuses the user.

---

### 3. `634ae8d` — feat: add legacy semantic helpers

**Adds three helper contracts for reasoning about pre-0.8 semantics.**

#### What it does

Introduces helper libraries generated alongside the compilation boundary when legacy contracts are detected:

1. **LegacyMath.sol** — `unchecked` arithmetic (`add`, `sub`, `mul`, `div`) replicating pre-0.8 wrapping behavior, plus overflow detection functions (`addOverflows`, `subUnderflows`, `mulOverflows`).

2. **OverflowDetector.sol** — Higher-level wrappers with positive-assertion semantics (returns `true` when safe): `noOverflow`, `noUnderflow`, `conserved`, `monotonic`. Designed for direct use with `t()`.

3. **LegacySafeCall.sol** — Abstract contract for gas-tracked low-level calls to distinguish `assert()` from `require()` in pre-0.8 contracts:
   - `_legacyCall`, `_legacyCallValue`, `_legacyStaticCall`
   - `_decodeLegacyRevert` — handles `Error(string)` selector and non-standard data
   - `_isLegacyAssert` — heuristic: failed + empty return data + gasUsed >= 98% of gasProvided = likely `assert()` (since INVALID opcode consumes all forwarded gas)

4. **legacy_contracts.md** — 500-line design doc + user guide with worked examples (UniswapV2 fuzzing, overflow detection, transfer conservation).

Both `CryticTester` and `CryticToFoundry` now inherit `LegacySafeCall` when legacy is active, making `_legacyCall` and `_isLegacyAssert` available throughout the inheritance chain.

#### Why

The compilation boundary from commit 1 solves the **import** problem, but pre-0.8 contracts have **semantic** differences critical for security testing:

- **Silent integer overflow**: The single most common vulnerability class in pre-0.8 contracts. A 0.8+ harness wrapping these calls in `unchecked` blocks allows the fuzzer to detect overflows instead of reverting.
- **`assert()` vs `require()`**: In pre-0.8, `assert()` uses the INVALID opcode (consumes all gas), while `require()` uses REVERT. A triggered `assert()` means the contract's own invariant check failed — a critical finding — not just input validation. Without gas tracking, both look identical from outside.

---

### 4. `7cd83e1` — refactor: consolidate legacy helpers into UncheckedMath + simplified LegacySafeCall

**API redesign based on practical usage feedback.**

#### What changed

- **Deleted**: `LegacyMath.sol`, `OverflowDetector.sol` (two libraries → one)
- **New**: `UncheckedMath.sol` (replaces both)
- **Simplified**: `LegacySafeCall.sol` (removed unnecessary functions)

#### UncheckedMath.sol API

| Category | Functions |
|----------|-----------|
| Overflow detection | `addDoesNotOverflow`, `subDoesNotUnderflow`, `mulDoesNotOverflow` |
| State transition checks | `increasedBy`, `decreasedBy`, `didNotDecrease`, `didNotIncrease`, `transferConserved` |
| Wrapping arithmetic | `wrappingAdd`, `wrappingSub`, `wrappingMul` |

Key naming changes:
- `addOverflows` (negative) → `addDoesNotOverflow` (positive) — for ergonomic use with `t()`
- `add`/`sub`/`mul` → `wrappingAdd`/`wrappingSub`/`wrappingMul` — explicit about behavior
- `div` dropped entirely (uint256 division can't overflow)

New state transition checks integrate with BeforeAfter ghost variable pattern:
- `transferConserved(sBefore, sAfter, rBefore, rAfter)` — checks sender didn't gain (underflow wrap), receiver didn't lose (overflow wrap), and deltas match

#### LegacySafeCall.sol simplification

- **Removed** `_legacyStaticCall` — view functions can just be called through the interface directly
- **Removed** `_decodeLegacyRevert` — most users only need assert vs require detection
- **Kept** `_legacyCall`, `_legacyCallValue`, `_isLegacyAssert`

#### Why

The three-library design had redundancy: `OverflowDetector` was thin wrappers around `LegacyMath`, requiring two imports for one task. The consolidated `UncheckedMath` provides one import with clear function names. The state transition checks (`increasedBy`, `transferConserved`) fill a gap — they integrate with the `__before()`/`__after()` ghost variable pattern that Recon harnesses use extensively.

---

### 5. `3e3911b` — fix: robustness improvements for multi-contract projects (A.1–A.11)

**Eleven fixes discovered when running against complex real-world projects (instadapp-dsa: 34 legacy contracts with same-name collisions).**

| ID | Fix | Why |
|----|-----|-----|
| A.1 | Auto-exclude contracts when `cast interface` fails on fallback/import patterns | Prevents broken imports; previous fallback to `isLegacy = false` could still fail compilation |
| A.2 | Recalculate `hasLegacy` after exclusions (`legacyContracts.some(c => c.enabled)`) | Handles the case where ALL legacy contracts had interface failures |
| A.3 | Filter out disabled contracts via `finalContracts` variable | Prevents disabled contracts from leaking into downstream code (config, coverage, functions) |
| A.4 | Use `forge install --no-git` for Chimera/setup-helpers | Prevents git submodule errors when target project has no git history |
| A.5 | Detect payable fallback/receive, wrap address cast in `payable()` | Prevents "address not payable" compilation errors |
| A.6 | Deduplicate functions by signature in per-contract buckets | Prevents duplicate handler generation when multiple sources define same ABI |
| A.7 | Deduplicate Setup imports by interface name | Prevents duplicate import errors for same-name legacy contracts |
| A.8 | Warn on artifact filename collisions (basename conflicts) | Alerts user when Foundry's `out/` directory structure may cause ambiguity |
| A.9 | Pass `--foundry-out-directory` to echidna cryticArgs | Fixes source-level coverage for projects with non-default `out` directory |
| A.10 | Pass `srcDir` to Makefile template | Fixes `generate-legacy-bytecodes.sh` for projects with non-default `src` directory |
| A.11 | Filter functions against first-matched contract ABI (same-name collision) | Drops functions from "wrong" ABI when two source files define same-name contract |

Additional: Adds Solidity reserved word detection to `safeInstanceName` — if `camelCase(contractName)` collides with a reserved word (`memory`, `storage`, `calldata`, `address`, `block`, `msg`, `setup`, etc.), appends `Contract` suffix (e.g., `Address` → `addressContract`).

#### Why

Real-world DeFi projects are messy. instadapp-dsa has 34 legacy contracts including two different `Controller` contracts in different directories, contracts named `Address` (Solidity keyword), and non-default Foundry directory structures. Each of these caused a distinct compilation or generation failure. After all 11 fixes: **zero compile errors on `forge build`**.

---

### 6. `13db464` — fix: constructor params for non-legacy contracts (A.12–A.14)

**Extends constructor parameter handling to standard (0.8+) contracts.**

| ID | Fix | Details |
|----|-----|---------|
| A.12 | Emit `defaultValue` constructor args for non-legacy contracts | Instead of empty `new Foo()` that fails on required params, generates `new Foo(address(0), 0, false)` with inline comments |
| A.13 | Add `bytes32 → bytes32(0)` to `defaultValue` helper | Missing type mapping caused blank constructor args for bytes32 params |
| A.14 | Detect tuple/struct constructor params and comment out the call | Can't auto-generate struct defaults from ABI alone (only has `tuple`, not struct name), so generates a TODO stub |

Tested against deri-v4 (97 Hardhat contracts, 37 with constructors): zero compile errors. Regression: instadapp-dsa still compiles clean.

#### Why

Commit 5 added constructor parameter extraction but only wired it into the legacy deployment path. Non-legacy contracts with constructors still got a generic `// TODO` comment, requiring users to manually look up the constructor signature. This commit provides the same quality-of-life improvement for standard contracts — the generated code compiles immediately and users only need to replace default values with meaningful ones.

---

### 7. `a1b6a38` — feat: auto-detect dynamic_test_linking and create echidna profile

**Fixes crytic-compile incompatibility with Foundry's `dynamic_test_linking` feature.**

#### What it does

Both `link.ts` and `link2.ts` now:

1. Read `foundry.toml` and check for `dynamic_test_linking = true`
2. If found and no `[profile.echidna]` exists, append:
   ```toml
   [profile.echidna]
   dynamic_test_linking = false
   ```
3. Pass `FOUNDRY_PROFILE=echidna` to `crytic-compile` / `forge build`
4. Print a note to use `FOUNDRY_PROFILE=echidna` when running echidna

Idempotent: if `[profile.echidna]` already exists, reuses it without modification.

#### Why

Foundry's `dynamic_test_linking` feature (introduced in Foundry 0.3.x) generates synthetic `foundry-pp/DeployHelperNNN.sol` files during compilation. crytic-compile cannot parse these files, causing `"Unknown file: foundry-pp/DeployHelperNNN.sol"` errors that completely block Echidna from running. The fix creates a Foundry profile that disables this feature specifically for Echidna/Medusa builds while leaving it enabled for normal Foundry test runs.

---

### 8. `2e6a481` — fix: prevent stale-op false positives + improve generated template guidance

**Fixes a subtle bug in `trackOp`/`updateGhosts` modifiers and adds practical property-writing hints.**

#### The stale-op bug

The `trackOp` modifier sets `currentOperation` to a function selector so that property functions can apply operation-specific assertions. **Problem**: if this value persists across calls, standalone properties (run by the fuzzer between target function calls) would incorrectly see a stale operation and trigger false positives.

**Fix** — two resets for belt-and-suspenders safety:
- `updateGhosts` resets `currentOperation = bytes4(0)` **before** `__before()` — clears any lingering `trackOp` value
- `trackOp` resets `currentOperation = bytes4(0)` **after** `__after()` — clears its own value after use

`bytes4(0)` serves as the "no operation in progress" sentinel. Property functions should check `currentOperation != bytes4(0)` before applying operation-specific logic.

#### Template guidance

- **Properties.sol**: Adds comments about `property_` vs `echidna_` prefix conventions, operation gating via `currentOperation`, dust threshold hints for fixed-point protocols (`if (amount > 1e15)`), and setup-minted token offsets.
- **AdminTargets.sol**: Adds NatSpec warning about governance false positives — admin targets use `asAdmin` modifier and can trivially break solvency/liveness invariants via pause, freeze, or oracle changes.
- **README**: Documents the reset behavior as step 5 in the trackOp lifecycle.

#### Why

The stale-op bug is subtle but high-impact. Without the reset, a fuzzer sequence like `deposit() → echidna_solvency()` would have `echidna_solvency` see `currentOperation == DEPOSIT_SELECTOR` and wrongly apply deposit-specific assertions even though the deposit already completed. The template guidance comes from real fuzzing experience — dust guards for WAD-denominated protocols and admin false-positive warnings save hours of debugging.

---

## Files Changed Summary

| File | Type | Description |
|------|------|-------------|
| `legacy_contracts.md` | New | Design doc + user guide for legacy support |
| `src/generator.ts` | Modified | Pragma detection, interface generation, exclusion logic, constructor params, artifact collision warnings |
| `src/link.ts` | Modified | Echidna profile detection for dynamic_test_linking |
| `src/link2.ts` | Modified | Same as link.ts for the forge build-info path |
| `src/templateManager.ts` | Modified | Legacy file generation, skip list, deduplication, config propagation |
| `src/types.ts` | Modified | `isLegacy`, `interfacePath`, `hasPayableFallback`, `constructorParams` fields |
| `src/templates/before-after.ts` | Modified | Stale-op reset in modifiers |
| `src/templates/bytecode-deployer.ts` | New | Assembly-level CREATE deployer |
| `src/templates/crytic-tester.ts` | Modified | Legacy deployment + LegacySafeCall inheritance |
| `src/templates/crytic-to-foundry.ts` | Modified | Legacy deployment via deployCode() |
| `src/templates/echidna-config.ts` | Modified | `--foundry-out-directory` in cryticArgs |
| `src/templates/handlebars-helpers.ts` | Modified | `artifactKey`, `defaultValue`, `hasTupleParam`, `safeInstanceName` helpers |
| `src/templates/index.ts` | Modified | Exports for new templates |
| `src/templates/legacy-bytecodes.ts` | New | Placeholder library template |
| `src/templates/legacy-safe-call.ts` | New | Assert vs require detection via gas tracking |
| `src/templates/legacy-script.ts` | New | Shell script template for bytecode extraction |
| `src/templates/makefile.ts` | New | Two-pass build orchestration |
| `src/templates/properties.ts` | Modified | Property-writing guidance comments |
| `src/templates/readme.ts` | Modified | trackOp reset documentation |
| `src/templates/setup.ts` | Modified | Interface-based deployment, constructor defaults |
| `src/templates/targets/admin-targets.ts` | Modified | Governance false-positive warning |
| `src/templates/targets/targets.ts` | Modified | Suppress legacy source imports |
| `src/templates/unchecked-math.ts` | New | Consolidated overflow/state-transition helpers |
| `src/templates/wake/handlebars_helpers.ts` | Modified | Reserved word detection for Wake path |
| `package-lock.json` | Modified | Version bump 0.0.30 → 0.0.34 |

---

## Testing Evidence

- **instadapp-dsa** (34 legacy contracts, same-name `Controller` collision): zero compile errors after `make build`
- **deri-v4** (97 Hardhat contracts, 37 with constructors): zero compile errors after `forge build`
- Regression: instadapp-dsa still compiles clean after constructor param changes
- Non-invasive: zero output changes when no pre-0.8 contracts are detected
