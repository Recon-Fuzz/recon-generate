# Breaking Changes: `feat/pre-08-legacy-support`

This document catalogs every change on this branch that affects generated output
for **non-legacy projects** (all contracts >=0.8, `hasLegacy = false`). The
legacy-specific code paths (`BytecodeDeployer`, `LegacyBytecodes`, `UncheckedMath`,
`LegacySafeCall`, `Makefile`, `generate-legacy-bytecodes.sh`) are properly gated
behind `hasLegacy` and will NOT appear in non-legacy output.

---

## Compile-Risk Changes

### 1. Import style: bare → named (Medium risk)

**Files:** `setup.ts`, `targets.ts`, `target-functions.ts`

```solidity
// BEFORE:  import "src/Vault.sol";
// AFTER:   import { Vault } from "src/Vault.sol";
```

Named imports are stricter than bare imports. If the contract name stored in
Foundry metadata does not exactly match the exported symbol in the `.sol` file,
the named import will fail to compile where the bare import would have succeeded.

**When this breaks:** Rare — only if the Foundry artifact filename differs from
the actual `contract` declaration name. Foundry generally keeps these in sync.

**Affected templates:**
- `Setup.sol` — contract variable declarations
- `*Targets.sol` — per-contract target files
- `TargetFunctions.sol` — dynamic contract imports

### 2. `Properties` added to CryticTester / CryticToFoundry inheritance (Low risk)

**Files:** `crytic-tester.ts`, `crytic-to-foundry.ts`

```solidity
// BEFORE:  contract CryticTester is TargetFunctions, CryticAsserts {
// AFTER:   contract CryticTester is Properties, TargetFunctions, CryticAsserts {
```

`Properties` is already inherited transitively through `TargetFunctions →
*Targets → Properties`. Adding it explicitly changes the Solidity C3
linearization order. Solidity deduplicates this, so it compiles — but `super`
call resolution order changes. This could affect projects with deeply overridden
functions in the diamond hierarchy.

**When this breaks:** Only if user code relies on `super.*()` resolution order
through the Chimera diamond. Unlikely in practice.

---

## Behavioral Changes (always run, not gated by `hasLegacy`)

### 3. Actor consistency tracking in BeforeAfter.sol

Three new state variables added unconditionally:

```solidity
address internal _beforeActor;
address internal _afterActor;
bool internal _actorConsistent;
```

Both `updateGhosts` and `trackOp` modifiers now call `_getActor()` twice per
invocation and set `_actorConsistent`. This adds gas overhead to every target
function call.

**Impact:** Adds ~3 storage slots and ~2 SLOAD/SSTORE pairs per call. Does not
break compilation. Properties comparing per-actor ghost state should check
`_actorConsistent` before asserting (new pattern, not enforced).

### 4. `currentOperation` reset semantics changed

```solidity
// updateGhosts — now resets BEFORE __before():
currentOperation = bytes4(0);

// trackOp — now resets AFTER __after():
currentOperation = bytes4(0);
```

**Before:** `currentOperation` persisted after a `trackOp`-wrapped call. A
standalone property (e.g., `echidna_solvency()`) called after `deposit()` would
see `currentOperation == DEPOSIT_SELECTOR`.

**After:** `currentOperation` is always `bytes4(0)` between calls. Standalone
properties see no active operation.

**Impact:** Any property that relied on `currentOperation` persisting across
calls will no longer trigger. This fixes false positives from stale operations
but is a **semantic change**.

### 5. `_ghost_setupMinted` mapping added to Setup.sol

```solidity
mapping(address => uint256) internal _ghost_setupMinted;

function _trackSetupMint(address token, uint256 amount) internal {
    _ghost_setupMinted[token] += amount;
}
```

Added unconditionally. New storage slot in every harness. Does not affect
runtime unless the user calls `_trackSetupMint()`. Benign addition.

### 6. Admin function auto-detection (not opt-in)

The admin-function-detector runs on all projects when AST source units are
available. It scans for functions with admin-like modifiers:

```
onlyOwner, onlyAdmin, onlyGovernance, onlyManager, onlyController,
onlyRole, onlyRoles, onlyMinter, onlyBurner, onlyPauser,
onlyPoolAdmin, onlyEmergencyAdmin, authorized, auth, requiresAuth
```

Detected functions are **automatically moved from regular `*Targets.sol` to
`AdminTargets.sol`**, changing them from `asActor` to `asAdmin` modifier.

**Impact:** Functions that were previously called as a random actor will now only
be called as the admin. This **silently restructures** the generated target files
without explicit user action.

**Recommendation:** Consider making this opt-in via `--auto-admin` flag, or at
minimum printing a clear warning listing which functions were auto-classified.

### 7. Hardcoded address scanning (not opt-in)

For every contract, the scanner checks:
1. Whether state variables are initialized with `0x`-prefixed 40-hex-char addresses
2. Whether the constructor (or any function transitively called from it) invokes
   methods on those variables

When `constructorCallsHardcoded = true`, the contract is:
- **Commented out in Setup.sol** (no deployment)
- **Target functions show "SKIPPED" block** instead of function definitions

**Impact:** Contracts with hardcoded mainnet addresses in constructor paths
**silently disappear** from the generated harness. This is correct behavior (they
would revert at runtime), but the user gets no interactive choice.

**Recommendation:** Consider making this a warning + flag (`--skip-hardcoded`)
rather than auto-skip. Or generate the deployment commented-out with a clear TODO
rather than fully removing target functions.

### 8. `forge install --no-git`

```typescript
// BEFORE:  forge install Recon-Fuzz/chimera
// AFTER:   forge install Recon-Fuzz/chimera --no-git
```

Dependencies are no longer tracked as git submodules. This fixes installation in
non-git directories but means `git submodule update` won't restore them.

### 9. Constructor auto-parameterization

```solidity
// BEFORE (broken):  myContract = new MyContract(); // TODO: Add parameters here
// AFTER (compiles):  myContract = new MyContract(address(0) /* admin */, 0 /* fee */);
```

For contracts with constructor params, the old code produced broken Solidity. The
new code fills in type-correct defaults. This is a **fix**, not a regression —
but the generated output differs.

Special cases:
- **Struct params:** Constructor call is commented out with TODO
- **Hardcoded addresses:** Deployment is commented out entirely
- **Enum params:** `EnumType(0)` default generated
- **Contract/interface params:** `ContractType(address(0))` default generated

### 10. `--foundry-out-directory` in echidna config

```yaml
# BEFORE:  cryticArgs: ["--foundry-compile-all"]
# AFTER:   cryticArgs: ["--foundry-compile-all", "--foundry-out-directory", "out"]
```

For projects with default `out = "out"`, this is a no-op. For custom `out`
directories, this is a correctness fix.

---

## Additive Changes (safe — comments only)

These add guidance comments to generated templates but emit no executable code:

| Template | Addition |
|----------|----------|
| `Properties.sol` | Profit oracle pattern, admin validation, actor consistency guard, address(0) guard, tolerance derivation, stale-vs-live values, delegation tracking, access control false positive guard |
| `BeforeAfter.sol` | Profit oracle infrastructure scaffold (commented out) |
| `AdminTargets.sol` | Admin validation negative test pattern |
| `DoomsdayTargets.sol` | Liveness / fund-locking test pattern |
| `README` | `trackOp` step 5 — reset documentation |

---

## Cosmetic Changes (safe — no behavioral impact)

| Change | Files |
|--------|-------|
| `// TODO: Add parameters here` removed for zero-arg constructors | `setup.ts` |
| Solidity reserved word protection (`Address` → `addressContract`) | `handlebars-helpers.ts` |
| `address payable` recognized as primitive (prevents spurious imports) | `utils.ts` |
| `int`/`uint` without width suffix recognized as primitive | `utils.ts` |
| `listAvailable()` output reformatted with safety tags | `generator.ts` |

---

## Summary

| # | Change | Risk | Opt-in? |
|---|--------|------|---------|
| 1 | Named imports | Medium (compile) | No — always applied |
| 2 | `Properties` in inheritance | Low (linearization) | No — always applied |
| 3 | Actor tracking state vars | Low (gas) | No — always generated |
| 4 | `currentOperation` reset | **High** (semantic) | No — always applied |
| 5 | `_ghost_setupMinted` | Low (storage) | No — always generated |
| 6 | Admin auto-detection | **High** (restructures targets) | No — should be opt-in |
| 7 | Hardcoded address scanning | **High** (comments out contracts) | No — should be opt-in |
| 8 | `--no-git` install | Low (dependency mgmt) | No — always applied |
| 9 | Constructor defaults | Low (fix) | No — always applied |
| 10 | Echidna out-directory | Low (no-op for defaults) | No — always applied |

**Items 4, 6, and 7 are the highest-impact changes** — they silently alter
runtime semantics or generated structure without user consent. Consider gating 6
and 7 behind opt-in flags or adding prominent warnings.
