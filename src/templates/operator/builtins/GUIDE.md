# Operator Suite — LLM Build Guide

This folder is a **raw scaffold** emitted by `recon-generate operator init`. It does **not compile
yet** — it is full of `// TODO` placeholders. Your job is to fill them in, deploying and wiring the
suite **one module at a time**, until it compiles, deploys, and fuzzes.

## Import / remapping convention (authoritative — applies to EVERY file)

SUT contracts live under `src/`. Import them with `src/...` paths and do **not** hedge per file:

```solidity
import {SomeContract} from "src/SomeContract.sol";
import {ISomeContract} from "src/interfaces/ISomeContract.sol";
```

Framework `deps/` are imported relatively (`./deps/Rvm.sol`, `./deps/BaseTargets.sol`, …). Your own
mocks/ghosts live under `test/` (e.g. `import {MockERC20} from "test/mocks/MockERC20.sol";`). If your
`foundry.toml` lacks a `src=` remapping, add `src/=src/` once — every scaffold file already assumes it.

## What you are looking at

```
deps/                 # framework — DO NOT EDIT (these already compile)
  Rvm.sol             # the cheatcode interface: rvm.getAddr/register/getActor/ghosts/...
  BaseTargets.sol     # abstract base: modifiers trackOp/asActor/asAdmin; inherits Asserts + Utils
  Asserts.sol         # comparators: t/eq/gt/gte/lt/lte/between/precondition (inherited via BaseTargets)
  Utils.sol           # error-checking: checkError(err, expected) + _getRevertMsg (inherited via BaseTargets)
  Panic.sol           # Panic code STRING constants (Panic.arithmeticPanic == "Panic(17)")
  GhostLib.sol        # off-chain KV: incUint/getUint/getBool/... (library — import to use)
  RegLib.sol          # growable address sets: pushAddr/pickAddr/atAddr (library — import to use)
  Names.sol           # pure label->address/pk: Names.pkOf/addrOf (library — import to use)
DepsTargets.sol       # STUB — you deploy the mock dependencies here
<Contract>Targets.sol # STUB (one per SUT contract) — guarded self-deploy + generated handlers
GhostVars.sol         # STUB — pre/post state snapshots (IGhost)
Properties.sol        # STUB — invariants + optimization targets
GUIDE.md              # this file
```

## Default imports per module

Every scaffolded `*Targets.sol` and `Properties.sol` carries the same import header:
  - `rvm` (the cheatcode handle) and `BaseTargets` (inherit — brings Asserts comparators + Utils
    error-checking + the `trackOp`/`asActor`/`asAdmin` modifiers) — always active.
  - `Panic` (string codes) and `GhostLib` (KV counters/canaries) — active, commonly used.
  - `RegLib` and `Names` — commented hints; uncomment when you need growable sets or permit signing.

## Core mental model

- **No central setup contract, no Resolve.** Each module is independent. Modules find each other by
  **label**: a module registers what it deploys with `rvm.register("label", addr)`, and any other
  module resolves it with `rvm.getAddr("label")`. Keccak-derived names (actors, assets) resolve
  without registration.
- **Actors** are the fuzzing senders: `rvm.getActor()` (current), `rvm.getActors()` (all),
  `rvm.getActor("deployer")` (the admin/owner). `asActor` pranks the current actor; `asAdmin` pranks
  `deployer`.
- **Deploy-in-place is idempotent.** Each Targets constructor is guarded:
  `if (rvm.getAddr("X") == address(0)) { deploy + register } else { resolve }`. This lets the operator
  redeploy a module after you edit it **without** wiping state.
- **Managers and campaign config are operator-provided.** You do not write a deployment script,
  actor manager, or asset manager — the operator drives deployment order, actor switching, and the
  fuzz loop for you.

## The build loop (do these IN ORDER)

1. **`DepsTargets.sol` — mocks first.** Deploy the mock/external dependencies the SUT constructors
   need. `rvm.register("label", addr)` each under a stable label. Mint to `rvm.getActors()`. (Or use
   `rvm.newAsset("label", 18)` for auto-registered mock tokens.) Nothing else can deploy until these
   labels resolve.

2. **`<Contract>Targets.sol` — deploy + wire + clamp.**
   - Fill the constructor args, resolving each dep with `rvm.getAddr("...")`.
   - Implement `_setupActors()`: approve the tokens this SUT pulls for every actor.
   - Add clamping to handlers whose raw args revert constantly (see **Clamping handlers** below).

3. **`GhostVars.sol` — snapshots.** Implement `__before()`/`__after()` (via the `__snapshot` helper)
   to capture the pre/post state your properties compare. Then deploy + register it (see **Ghost
   registration end-to-end** below) — until registered, `trackOp` is a no-op.

4. **`Properties.sol` — invariants.** Resolve SUT + GhostVars by label. Write `property_*()` boolean
   invariants (use `eq/gte/...` with reason strings) and `optimize_*()` maximization targets. Generate
   real named property skeletons with `recon-generate operator property <Name>`.

## Clamping handlers

Generated handlers call the SUT with **raw fuzzer args**. Many SUT functions revert immediately on
ill-shaped input (out-of-range amounts, unregistered addresses, mismatched arrays), so the fuzzer
wastes the action. A **clamped variant** turns raw entropy into well-formed input so the call lands
and coverage climbs. Keep the raw handler too (it can still find shape-related bugs); add a clamped
sibling next to it.

The two everyday clamping moves:

- **Bound a scalar** with the inherited `between(value, lo, hi)` comparator.
- **Pick a real address** from a registry set instead of fuzzing a random address that always reverts.
  Use `RegLib` for a growable set (push addresses as they become valid, pick by entropy), or
  `rvm.count(label)` + `RegLib.atAddr(label, i)` to index into it.

Generic example — bound an amount and pick a registered target:

```solidity
import {RegLib} from "./deps/RegLib.sol";

string internal constant TARGETS = "deployedTargets"; // a growable set you push into elsewhere

function foo_clamped(uint256 entropy, uint256 amt) public trackOp asActor {
    uint256 n = rvm.count(TARGETS);
    if (n == 0) return; // nothing valid to act on yet
    address target = RegLib.atAddr(TARGETS, entropy % n);

    uint256 bounded = between(amt, 1, 1e24); // keep the amount in a sane range

    sut.foo(target, bounded);
}
```

For array-shaped functions, build the arrays from a single `(target, amount)` pair inside the clamped
handler so they satisfy the SUT's structural requirements (equal lengths, no duplicates, etc.)
instead of relying on the fuzzer to produce a valid shape by chance.

## Ghost registration end-to-end

A ghost only fires once the operator knows about it. Snapshotting is split across two worlds — be
explicit about which steps are **Solidity files you write** vs **operator/MCP actions you trigger**:

| Step | World | What you do |
|------|-------|-------------|
| (a) write `GhostVars` | **Solidity (you author)** | Implement `__before()`/`__after()` (via `__snapshot`) in `GhostVars.sol`, reading SUT state by label (`SomeContract(rvm.getAddr("SomeContract"))`). Optionally store snapshots in the off-chain KV via `GhostLib`/`rvm.ghostSet`/`ghostGet`, or in plain (non-mapping) storage vars. |
| (b) deploy `GhostVars` | **Operator/MCP (you trigger)** | Have the operator deploy the compiled `GhostVars` contract (e.g. the `deploy_*` MCP tool). This is NOT a Solidity deploy script — there is no `forge script` here; the operator drives deployment. |
| (c) `register_ghost` | **Operator/MCP (you trigger)** | Call the `register_ghost` MCP tool with the deployed address. Now it appears in `rvm.ghosts()`, and the `trackOp` modifier starts calling its `__before()`/`__after()` around every tracked action. |
| (d) `start_fuzzing` | **Operator/MCP (you trigger)** | Start the campaign. Properties that read the ghost snapshots can now observe real pre/post deltas. |

**Key boundary:** the only Solidity file the LLM writes for ghosts is `GhostVars.sol` (step a). Steps
(b) deploy, (c) `register_ghost`, and (d) `start_fuzzing` are operator/MCP actions the LLM **triggers**
— they are not Solidity scripts and nothing in the suite calls `register_ghost` itself. Until step (c)
runs, `rvm.ghosts()` is empty and `trackOp` does nothing, so any property comparing before/after state
will see stale/zero snapshots. Register first, then fuzz.

## How to resolve peers

```solidity
SomeContract sut = SomeContract(rvm.getAddr("SomeContract"));
address token    = rvm.getAddr("token");
address actor    = rvm.getActor();          // current fuzz sender
address admin    = rvm.getActor("deployer"); // owner of everything the suite deploys
```

## How redeploy-in-place works

Every Targets constructor checks `rvm.getAddr("X")`. First deploy: it's `address(0)`, so the module
constructs the SUT, registers it, and runs `_setupActors()`. Later redeploys: the address resolves,
so the module just re-binds its local handle to the existing instance — **state is preserved**. Keep
`_setupActors()` re-callable (idempotent approvals) so actors added after first deploy still get set up.

## Definition of done

- `forge build` (or the operator's compile step) passes — no TODOs left that break compilation.
- Each module deploys in order: Deps → SUT Targets → GhostVars → Properties.
- Handlers don't revert on every call (clamping works); coverage climbs.
- At least one real `property_*` and the ghost it depends on are wired and registered.
