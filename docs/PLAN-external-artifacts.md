# Plan: External Artifact Support (Hardhat / Brownie / Raw Solc)

## Problem

recon-generate is Foundry-only. Contract discovery (`findSourceContracts()`) reads
`out/{File.sol}/{Contract}.json` and expects Foundry-specific fields:

```
json.metadata.settings.compilationTarget  → { "src/Foo.sol": "Foo" }
json.abi                                  → standard ABI array
json.bytecode.object                      → "0x608060..."
```

Projects compiled with **Hardhat**, **Brownie**, or **raw solc** cannot be used.
The legacy bytecode pipeline already proves the pattern works — any creation
bytecode can be deployed via `BytecodeDeployer` + `LegacyBytecodes.sol`. We just
need an artifact loader that reads external formats.

## Goal

Add a `--artifacts <path>` CLI flag that points to a directory of pre-compiled
artifacts (Hardhat, Brownie, or raw solc JSON). recon-generate will:

1. Auto-detect the artifact format
2. Extract ABI + creation bytecode from each contract
3. Treat them identically to legacy (pre-0.8) contracts — generate interfaces,
   embed bytecodes in `LegacyBytecodes.sol`, deploy via `BytecodeDeployer`
4. Optionally load build-info for symbol resolution (Hardhat only)

## Artifact Format Reference

### Foundry (current)

```
out/{FileName.sol}/{ContractName}.json
```
```json
{
  "abi": [...],
  "metadata": {
    "settings": {
      "compilationTarget": { "src/File.sol": "ContractName" }
    }
  },
  "bytecode": { "object": "0x608060..." }
}
```

### Hardhat v2/v3

```
artifacts/contracts/{path}/{ContractName}.sol/{ContractName}.json
```
```json
{
  "_format": "hh-sol-artifact-1",          // or "hh3-artifact-1"
  "contractName": "ContractName",
  "sourceName": "contracts/File.sol",
  "abi": [...],
  "bytecode": "0x608060...",               // flat string, NOT nested
  "deployedBytecode": "0x608060...",
  "linkReferences": {},
  "deployedLinkReferences": {}
}
```

Build-info (optional):
```
artifacts/build-info/{hash}.json
```
```json
{
  "_format": "hh-sol-build-info-1",
  "solcVersion": "0.8.28",
  "input": { "sources": { ... }, "settings": { ... } },
  "output": {
    "sources": { "contracts/File.sol": { "id": 0, "ast": { ... } } },
    "contracts": {
      "contracts/File.sol": {
        "ContractName": {
          "abi": [...],
          "evm": { "bytecode": { "object": "0x..." } }
        }
      }
    }
  }
}
```

### Brownie

```
build/contracts/{ContractName}.json
```
```json
{
  "abi": [...],
  "contractName": "ContractName",
  "sourcePath": "contracts/File.sol",
  "bytecode": "0x608060...",               // flat string
  "deployedBytecode": "0x608060...",
  "compiler": { "version": "0.8.17", "evm_version": "london" },
  "type": "contract"                       // "contract" | "library" | "interface"
}
```

No build-info equivalent.

### Raw solc JSON output

```json
{
  "contracts": {
    "src/File.sol": {
      "ContractName": {
        "abi": [...],
        "evm": {
          "bytecode": { "object": "608060..." }
        }
      }
    }
  },
  "sources": {
    "src/File.sol": { "id": 0, "ast": { ... } }
  }
}
```

## Architecture

### New file: `src/artifactLoader.ts`

Single module with format detection + normalization. Returns the same
`ContractMetadata[]` that `findSourceContracts()` produces.

```typescript
// Types
type ArtifactFormat = 'foundry' | 'hardhat' | 'brownie' | 'solc-json';

interface ExternalArtifact {
  name: string;           // Contract name
  sourcePath: string;     // Original source path (for artifact key)
  abi: any[];             // Standard Ethereum ABI
  bytecode: string;       // Creation bytecode hex (no 0x prefix)
}

// Public API
export async function loadExternalArtifacts(
  artifactsPath: string,
  options?: { format?: ArtifactFormat }
): Promise<{ artifacts: ExternalArtifact[]; format: ArtifactFormat }>;
```

### Format auto-detection logic

```
1. Check if any JSON file has `_format` starting with "hh"  → hardhat
2. Check if any JSON file has `"type": "contract"`
   and `"sourcePath"` field                                  → brownie
3. Check if any JSON file has `"contracts"` at top level
   with nested `evm.bytecode.object`                         → solc-json
4. Check if directory structure matches out/{Dir}/*.json
   with `metadata.settings.compilationTarget`                → foundry
5. Otherwise                                                 → error
```

The detection should scan at most 5 JSON files to decide, not the whole tree.

### Extraction per format

#### Hardhat
```typescript
function loadHardhat(dir: string): ExternalArtifact[] {
  // Walk dir recursively for *.json (skip *.dbg.json, build-info/)
  // For each:
  //   name      = json.contractName
  //   source    = json.sourceName
  //   abi       = json.abi
  //   bytecode  = json.bytecode.replace(/^0x/, '')
  // Skip if bytecode is empty/null/"0x" (interfaces, abstract)
  // Skip if name contains "Mock" (unless --include forces it)
}
```

#### Brownie
```typescript
function loadBrownie(dir: string): ExternalArtifact[] {
  // Walk dir for *.json
  // For each:
  //   name      = json.contractName
  //   source    = json.sourcePath
  //   abi       = json.abi
  //   bytecode  = json.bytecode.replace(/^0x/, '')
  // Skip json.type === "interface" or "library"
  // Skip empty bytecodes
}
```

#### Raw solc JSON
```typescript
function loadSolcJson(filePath: string): ExternalArtifact[] {
  // Single file, not a directory
  // For each contracts[sourcePath][contractName]:
  //   name      = contractName
  //   source    = sourcePath
  //   abi       = entry.abi
  //   bytecode  = entry.evm.bytecode.object (may lack 0x prefix)
}
```

### Integration points in `generator.ts`

#### 1. CLI flag (index.ts)

```typescript
.option('--artifacts <path>', 'Path to external artifacts directory (Hardhat/Brownie/solc)')
```

Pass through to `ReconGenerator` options.

#### 2. `findSourceContracts()` — append external artifacts

After the existing Foundry artifact scan, if `--artifacts` is set:

```typescript
// At end of findSourceContracts():
if (this.options.artifactsPath) {
  const { artifacts, format } = await loadExternalArtifacts(this.options.artifactsPath);
  console.log(`[recon-generate] Loaded ${artifacts.length} contract(s) from ${format} artifacts`);

  for (const ext of artifacts) {
    // Mark ALL external artifacts as legacy — they can't be imported directly by
    // the 0.8+ test harness, so they need interfaces + bytecode deployment
    contracts.push({
      path: ext.sourcePath,
      name: ext.name,
      jsonPath: '',          // no Foundry artifact
      abi: ext.abi,
      enabled: true,
      separated: true,
      isLegacy: true,        // force legacy treatment
      hasPayableFallback: ext.abi.some(
        (e: any) => (e.type === 'receive' || e.type === 'fallback')
                    && e.stateMutability === 'payable'
      ),
      constructorParams: extractCtorParams(ext.abi),
      externalBytecode: ext.bytecode,   // NEW field — see below
    });
  }
}
```

#### 3. New field on ContractMetadata (types.ts)

```typescript
export type ContractMetadata = {
  // ... existing fields ...
  externalBytecode?: string;  // hex bytecode for externally-compiled contracts
};
```

This field tells the legacy script to use the pre-extracted bytecode instead of
reading from Foundry's `out/` directory.

#### 4. `generate-legacy-bytecodes.sh` — support pre-extracted bytecodes

The current shell script scans `out/` for artifacts. For external contracts, the
bytecode is already known at generation time. Two options:

**Option A (preferred): Generate bytecodes programmatically in TypeScript**

Instead of shelling out to `generate-legacy-bytecodes.sh`, generate
`LegacyBytecodes.sol` directly in `generator.ts` when external artifacts are
present. The shell script still runs for Foundry-compiled legacy contracts.

Add a method to `generator.ts`:

```typescript
private async generateExternalBytecodes(
  contracts: ContractMetadata[]
): Promise<Map<string, string>> {
  // Returns map of "File.sol:ContractName" → hex bytecode
  // for contracts with externalBytecode set
  const map = new Map<string, string>();
  for (const c of contracts) {
    if (c.externalBytecode) {
      const fileName = c.path.split('/').pop() || c.path;
      const key = `${fileName}:${c.name}`;
      map.set(key, c.externalBytecode);
    }
  }
  return map;
}
```

Then in the template for `LegacyBytecodes.sol`, merge both sources:
- Shell script output (Foundry-compiled legacy contracts)
- Programmatic output (external artifacts)

**Option B: Write a JSON sidecar for the shell script**

Write external bytecodes to `.recon/external-bytecodes.json`:
```json
{
  "File.sol:Contract": "608060..."
}
```

Modify `generate-legacy-bytecodes.sh` to read and merge this file if it exists.

**Recommendation**: Option A is cleaner — it avoids shell script complexity and
the bytecodes are already in memory. The shell script becomes the fallback for
pure-Foundry legacy contracts only.

#### 5. Interface generation — works as-is

`generateInterface()` already takes an ABI array and calls `cast interface`.
External artifacts have ABI arrays, so no changes needed. The method already:
- Checks if interface exists (won't overwrite)
- Writes to `src/interfaces/I{ContractName}.sol`
- Handles empty ABIs gracefully

#### 6. Build-info for Hardhat (optional, lower priority)

If `--artifacts` points to a Hardhat project with `artifacts/build-info/*.json`,
we can optionally load it for symbol resolution:

```typescript
// In loadExternalArtifacts(), also return:
buildInfo?: {
  sources: Record<string, { ast: any }>;
  // Same shape as Foundry's build-info output
};
```

This feeds into `buildExportedSymbolsMap()` which already expects:
```
buildOutput.sources[filePath].ast.exportedSymbols
buildOutput.sources[filePath].ast.nodes[].nodeType
buildOutput.sources[filePath].ast.nodes[].name
```

Hardhat build-info has the same structure (it's standard solc output). The field
paths are identical:
- Foundry: `buildInfo.output.sources[path].ast`
- Hardhat: `buildInfo.output.sources[path].ast`

Brownie and raw solc don't have build-info, so symbol resolution would be
unavailable (no `extraImports` in templates — acceptable degradation).

## Files to Modify

| File | Change | Lines |
|------|--------|-------|
| `src/artifactLoader.ts` | **NEW** — format detection + extraction | ~150 |
| `src/types.ts` | Add `externalBytecode?: string` to `ContractMetadata` | +1 |
| `src/index.ts` | Add `--artifacts <path>` flag, pass to generator | +3 |
| `src/generator.ts` | Import loader, call in `findSourceContracts()`, merge bytecodes in `generate()` | ~40 |
| `src/templates/legacy-script.ts` | Minor: accept optional external bytecodes JSON | ~15 |

**Total: ~210 lines of new code, 1 new file**

## Verification Plan

### Test 1: Hardhat project

```bash
# In a Hardhat project, compile first:
cd /path/to/hardhat-project && npx hardhat compile

# Then from the Foundry project:
cd /path/to/foundry-project
recon-generate --artifacts /path/to/hardhat-project/artifacts --force

# Verify:
# - External contracts appear in target files
# - Interfaces generated in src/interfaces/
# - LegacyBytecodes.sol contains their bytecodes
# - `make build` compiles without errors
```

### Test 2: Brownie project

```bash
cd /path/to/brownie-project && brownie compile

cd /path/to/foundry-project
recon-generate --artifacts /path/to/brownie-project/build/contracts --force
```

### Test 3: Raw solc output

```bash
solc --combined-json abi,bin src/Foo.sol > artifacts.json

cd /path/to/foundry-project
recon-generate --artifacts artifacts.json --force
```

### Test 4: Mixed mode

```bash
# Foundry project with some contracts + external Hardhat artifacts
recon-generate --artifacts /path/to/hardhat/artifacts --force

# Should produce:
# - Foundry contracts: normal target files
# - External contracts: legacy-style (interfaces + bytecodes)
# - Both in same harness, interoperable
```

## Edge Cases

1. **Name collisions**: External contract has same name as Foundry contract.
   The existing A.11 ABI-filter handles this — first-matched ABI wins, extras
   are dropped with a warning.

2. **Library linking**: Hardhat/Brownie artifacts may have unresolved link
   references (`__$hash$__` placeholders in bytecode). Detect these and warn:
   ```
   [recon-generate] Warning: Contract "Foo" has unresolved library links.
   Deployment will fail. Link libraries before extracting artifacts.
   ```

3. **Empty bytecodes**: Interfaces and abstract contracts produce empty
   bytecodes. Skip them during artifact loading.

4. **Constructor args**: External contracts with constructor params need the
   same `constructorParams` extraction. The ABI has this — extract from
   `abi.find(e => e.type === 'constructor').inputs`.

5. **Duplicate artifacts**: Hardhat artifacts dir may contain multiple versions
   of the same contract (from different compilation runs). Use the most recent
   file by mtime, same as `loadLatestBuildInfo()` does for Foundry.

6. **Vyper contracts**: Brownie supports Vyper. The ABI format is identical to
   Solidity, and bytecodes are just EVM bytecodes. Should work transparently.
   The `cast interface` step produces a Solidity 0.8+ interface from any ABI.

## Rollout

1. **Phase 1**: `artifactLoader.ts` with Hardhat support + integration.
   Most demand, cleanest format, has build-info.

2. **Phase 2**: Brownie support. Simpler format but declining ecosystem.

3. **Phase 3**: Raw solc JSON. Niche but enables any custom compilation pipeline.

## Non-Goals

- **Compiling Hardhat/Brownie projects** — we only read pre-compiled artifacts.
  User must compile with their native toolchain first.
- **Hardhat config parsing** — we don't read `hardhat.config.js/ts`. The
  `--artifacts` flag replaces that.
- **npm/yarn dependency resolution** — external contracts may import from
  `node_modules`. That's the user's compilation toolchain's problem.
- **Source-level coverage for external contracts** — would need source maps
  from build-info. Out of scope for Phase 1.
