import * as fs from 'fs/promises';
import * as path from 'path';
import { camel, snake, pascal } from 'case';
import { contractManagerTemplate } from './templates/managers/contract-manager';
import { contractManagersTargetsTemplate } from './templates/managers/managers-handler-targets';
import { scaffoldSetupTemplate } from './templates/managers/scaffold-setup';
import { scaffoldTargetFunctionsTemplate } from './templates/managers/scaffold-target-functions';
import { generateMockFromAbi, findAbiInBuildOutput, MockGenerationResult } from './mock-generator';
import { loadLatestBuildInfo } from './utils';
import {
  beforeAfterTemplate,
  propertiesTemplate,
  cryticTesterTemplate,
  cryticToFoundryTemplate,
  managersTargetsTemplate,
  doomsdayTargetsTemplate,
  echidnaConfigTemplate,
  medusaConfigTemplate,
} from './templates';

// ── Types for the setup-config-spec.json ──

interface ParamSpec {
  kind: string;
  description: string;
}

interface ContractSpec {
  classification: string;
  file: string;
  constructorArgs: Record<string, ParamSpec>;
  storageSlots?: Record<string, ParamSpec>;
  mockInterface?: string; // e.g. "src/interfaces/IChainlinkFeed.sol"
}

interface RelationSpec {
  source: string;
  target: string;
  cardinality: string;
  type: string;
  label?: string;
}

interface ConfigSpec {
  version: string;
  deploymentOrder: string[];
  cyclicDependencies?: string[];
  contracts: Record<string, ContractSpec>;
  relations: RelationSpec[];
  assets: Array<{ name: string; decimals: number; role: string }>;
  actors: Array<{ name: string }>;
}

// ── Resolved param types ──

interface ResolvedParam {
  name: string;
  solExpr: string;
  solType: string;
  isUnresolved: boolean; // true → becomes a _newX() signature param
}

interface StructGroup {
  prefix: string;      // e.g. "_feeInfo"
  members: Array<{
    field: string;      // e.g. "exitFeeBps"
    solExpr: string;
    solType: string;
    description: string;
  }>;
}

interface ManagerContext {
  contractName: string;               // e.g. "BorrowController"
  managerName: string;                // e.g. "ReconBorrowControllerManager"
  camelName: string;                  // e.g. "borrowController"
  snakeName: string;                  // e.g. "borrow_controller"
  flatParams: ResolvedParam[];        // non-struct, resolved params for new() call
  structGroups: StructGroup[];        // grouped dot-notation params
  unresolvedParams: ResolvedParam[];  // params that become _newX() signature args
  allParamsOrdered: string[];         // original constructor param order
  hasFactory: boolean;                // true if a "creates" relation targets this contract
  file: string;                       // source file path
}

// ── Core logic ──

/**
 * Scan relations for 1:N / N:1 / N:M, return Set<string> of N-side contract names.
 */
export function identifyManagedContracts(config: ConfigSpec): Set<string> {
  const managed = new Set<string>();

  for (const rel of config.relations) {
    switch (rel.cardinality) {
      case '1:N':
        // target is the N-side
        managed.add(rel.target);
        break;
      case 'N:1':
        // source is the N-side
        managed.add(rel.source);
        break;
      case 'N:M':
        // both sides
        managed.add(rel.source);
        managed.add(rel.target);
        break;
      // 1:1 → no manager needed
    }
  }

  return managed;
}

/**
 * Detect dot-notation params and group by prefix.
 * e.g. { "_feeInfo.exitFeeBps": ..., "_feeInfo.feeVault": ... } → group "_feeInfo"
 */
export function groupConstructorParams(
  args: Record<string, ParamSpec>
): { flat: string[]; groups: Map<string, Array<{ field: string; paramName: string; spec: ParamSpec }>> } {
  const flat: string[] = [];
  const groups = new Map<string, Array<{ field: string; paramName: string; spec: ParamSpec }>>();

  for (const [paramName, spec] of Object.entries(args)) {
    const dotIdx = paramName.indexOf('.');
    if (dotIdx > 0) {
      const prefix = paramName.slice(0, dotIdx);
      const field = paramName.slice(dotIdx + 1);
      if (!groups.has(prefix)) groups.set(prefix, []);
      groups.get(prefix)!.push({ field, paramName, spec });
    } else {
      flat.push(paramName);
    }
  }

  return { flat, groups };
}

/**
 * Infer Solidity type from a param spec.
 */
function inferSolType(spec: ParamSpec): string {
  switch (spec.kind) {
    case 'asset':
    case 'actor':
    case 'contractAddress':
    case 'relatedContract':
      return 'address';
    case 'concrete': {
      const desc = spec.description;
      if (/^true|^false/i.test(desc)) return 'bool';
      if (/^0x/i.test(desc)) return 'address';
      // number → uint256
      if (/^\d/.test(desc)) return 'uint256';
      return 'uint256'; // fallback
    }
    case 'constant':
    case 'viewFunction':
      // These could be any type; default to uint256 but mark as TODO
      return 'uint256';
    case 'unset':
    default:
      return 'address';
  }
}

/**
 * Map a single constructor arg's kind to a Solidity expression.
 */
export function resolveParam(
  paramName: string,
  spec: ParamSpec,
  managedContracts: Set<string>,
): ResolvedParam {
  const solType = inferSolType(spec);

  switch (spec.kind) {
    case 'asset':
      return { name: paramName, solExpr: '_getAsset()', solType: 'address', isUnresolved: false };

    case 'actor':
      return { name: paramName, solExpr: '_getActor()', solType: 'address', isUnresolved: false };

    case 'contractAddress': {
      // Extract contract name from description: "Address of SomeContract"
      const match = spec.description.match(/Address of (.+)/);
      const contractName = match ? match[1].trim() : '';
      if (contractName && managedContracts.has(contractName)) {
        return { name: paramName, solExpr: `_get${contractName}()`, solType: 'address', isUnresolved: false };
      }
      if (contractName) {
        const instanceVar = camel(contractName);
        return { name: paramName, solExpr: `address(${instanceVar})`, solType: 'address', isUnresolved: false };
      }
      return { name: paramName, solExpr: `address(0) /* TODO(LLM): ${spec.description} */`, solType: 'address', isUnresolved: false };
    }

    case 'relatedContract':
      return { name: paramName, solExpr: `address(0) /* TODO(LLM): related contract */`, solType: 'address', isUnresolved: false };

    case 'concrete': {
      const desc = spec.description;
      // Extract just the value part (before any bounds info)
      const valuePart = desc.split(' (bounds:')[0].trim();
      if (/^true$/i.test(valuePart)) return { name: paramName, solExpr: 'true', solType: 'bool', isUnresolved: false };
      if (/^false$/i.test(valuePart)) return { name: paramName, solExpr: 'false', solType: 'bool', isUnresolved: false };
      if (/^0x/i.test(valuePart)) return { name: paramName, solExpr: valuePart, solType: 'address', isUnresolved: false };
      // Quoted string
      if (valuePart.startsWith('"') || valuePart.startsWith("'")) {
        const cleaned = valuePart.replace(/^["']|["']$/g, '');
        return { name: paramName, solExpr: `"${cleaned}"`, solType: 'string memory', isUnresolved: false };
      }
      // Number
      if (/^\d/.test(valuePart)) {
        return { name: paramName, solExpr: valuePart, solType, isUnresolved: false };
      }
      // Treat remaining values as string literals (e.g. unquoted names/symbols)
      return { name: paramName, solExpr: `"${valuePart}"`, solType: 'string memory', isUnresolved: false };
    }

    case 'constant': {
      // description format: "ContractName.varName"
      return { name: paramName, solExpr: spec.description, solType, isUnresolved: false };
    }

    case 'viewFunction': {
      // description format: "ContractName.functionName()"
      const expr = spec.description;
      return { name: paramName, solExpr: expr, solType, isUnresolved: false };
    }

    case 'unset':
    default:
      return { name: paramName, solExpr: paramName, solType, isUnresolved: true };
  }
}

/**
 * Build full template context for one managed contract.
 */
export function buildTemplateContext(
  contractName: string,
  contractSpec: ContractSpec,
  managedContracts: Set<string>,
  config: ConfigSpec,
): ManagerContext {
  const args = contractSpec.constructorArgs || {};
  const { flat, groups } = groupConstructorParams(args);

  // Resolve flat params
  const flatParams: ResolvedParam[] = flat.map(name =>
    resolveParam(name, args[name], managedContracts)
  );

  // Build struct groups
  const structGroups: StructGroup[] = [];
  for (const [prefix, members] of groups) {
    structGroups.push({
      prefix,
      members: members.map(m => {
        const resolved = resolveParam(m.paramName, m.spec, managedContracts);
        return {
          field: m.field,
          solExpr: resolved.solExpr,
          solType: resolved.solType,
          description: m.spec.description,
        };
      }),
    });
  }

  // Collect unresolved params (become _newX() function signature params)
  const unresolvedParams = flatParams.filter(p => p.isUnresolved);

  // Check if any "creates" relation targets this contract (factory pattern)
  const hasFactory = config.relations.some(
    r => r.target === contractName && r.type === 'creates'
  );

  // Preserve original constructor param order
  const allParamsOrdered = Object.keys(args);

  return {
    contractName,
    managerName: `Recon${contractName}Manager`,
    camelName: camel(contractName),
    snakeName: snake(contractName),
    flatParams,
    structGroups,
    unresolvedParams,
    allParamsOrdered,
    hasFactory,
    file: contractSpec.file,
  };
}

/**
 * Detect cyclic dependencies between managed contracts.
 */
function detectCycles(contexts: ManagerContext[], config: ConfigSpec): string[][] {
  const cycles: string[][] = [];
  const managed = new Set(contexts.map(c => c.contractName));

  for (const ctx of contexts) {
    for (const otherCtx of contexts) {
      if (ctx.contractName >= otherCtx.contractName) continue; // avoid duplicates
      const aRefsB = ctx.flatParams.some(p =>
        p.solExpr.includes(`_get${otherCtx.contractName}()`)
      );
      const bRefsA = otherCtx.flatParams.some(p =>
        p.solExpr.includes(`_get${ctx.contractName}()`)
      );
      if (aRefsB && bRefsA) {
        cycles.push([ctx.contractName, otherCtx.contractName]);
      }
    }
  }
  return cycles;
}

// ── Helpers for scaffold context ──

interface SingletonContract {
  name: string;
  camelName: string;
  file: string;
  ctorArgs: string; // rendered Solidity constructor call arguments
  classification: string;
}

/**
 * Build the constructor call arguments for a singleton (non-managed) contract.
 */
function buildSingletonConstructorArgs(
  contractSpec: ContractSpec,
  managedContracts: Set<string>,
): string {
  const args = contractSpec.constructorArgs || {};
  if (Object.keys(args).length === 0) return '';

  const { flat, groups } = groupConstructorParams(args);
  const parts: string[] = [];

  // Track which struct prefixes we've already emitted
  const emittedPrefixes = new Set<string>();

  const allKeys = Object.keys(args);
  let i = 0;
  while (i < allKeys.length) {
    const key = allKeys[i];
    const dotIdx = key.indexOf('.');
    if (dotIdx > 0) {
      const prefix = key.slice(0, dotIdx);
      if (!emittedPrefixes.has(prefix)) {
        emittedPrefixes.add(prefix);
        const group = groups.get(prefix);
        if (group) {
          const memberHints = group.map(m => {
            const resolved = resolveParam(m.paramName, m.spec, managedContracts);
            return `.${m.field} = ${resolved.solExpr}`;
          }).join(', ');
          parts.push(`0 /* TODO(LLM): struct ${prefix} — { ${memberHints} } */`);
        }
        // Skip all keys with this prefix
        while (i < allKeys.length && allKeys[i].startsWith(prefix + '.')) i++;
        continue;
      }
    } else {
      const resolved = resolveParam(key, args[key], managedContracts);
      parts.push(resolved.isUnresolved ? `0 /* TODO(LLM): ${key} */` : resolved.solExpr);
    }
    i++;
  }
  return parts.join(', ');
}

// ── Orchestrator ──

export interface ManagersOptions {
  outputDir?: string;
  scaffold?: boolean;
  forgeOut?: string; // forge output dir relative to project root (default: 'out')
}

export async function runManagers(configPath: string, options: ManagersOptions = {}) {
  // Read config
  const raw = await fs.readFile(configPath, 'utf-8');
  const config: ConfigSpec = JSON.parse(raw);

  // Identify managed contracts
  const managed = identifyManagedContracts(config);

  if (managed.size === 0) {
    console.log('No N>1 relations found in config — no managers to generate.');
    return;
  }

  console.log(`Found ${managed.size} contract(s) needing managers: ${[...managed].join(', ')}`);

  // Build contexts for contracts that exist in the config
  const contexts: ManagerContext[] = [];
  for (const name of managed) {
    const contractSpec = config.contracts[name];
    if (!contractSpec) {
      console.warn(`  ⚠ Contract "${name}" is referenced in relations but not found in contracts config — skipping.`);
      continue;
    }
    contexts.push(buildTemplateContext(name, contractSpec, managed, config));
  }

  if (contexts.length === 0) {
    console.log('No contracts with config entries found — nothing to generate.');
    return;
  }

  // Detect cycles
  const cycles = detectCycles(contexts, config);
  if (cycles.length > 0) {
    console.warn('\n⚠ Cyclic dependencies detected between managed contracts:');
    for (const [a, b] of cycles) {
      console.warn(`  ${a} ↔ ${b} — review deploy ordering in setup`);
    }
    console.warn('');
  }

  // Determine output directory
  const configDir = path.dirname(configPath);
  const baseDir = options.outputDir
    ? (path.isAbsolute(options.outputDir) ? options.outputDir : path.resolve(configDir, options.outputDir))
    : path.resolve(configDir, 'test/recon');

  const managersDir = path.join(baseDir, 'managers');
  const targetsDir = path.join(baseDir, 'targets');

  await fs.mkdir(managersDir, { recursive: true });
  await fs.mkdir(targetsDir, { recursive: true });

  // Generate per-contract manager files
  for (const ctx of contexts) {
    const content = contractManagerTemplate(ctx);
    const filePath = path.join(managersDir, `${ctx.managerName}.sol`);
    await fs.writeFile(filePath, content);
    console.log(`  ✓ ${path.relative(configDir, filePath)}`);
  }

  // Generate ContractManagersTargets.sol
  const targetsContent = contractManagersTargetsTemplate({
    managers: contexts,
  });
  const targetsPath = path.join(targetsDir, 'ContractManagersTargets.sol');
  await fs.writeFile(targetsPath, targetsContent);
  console.log(`  ✓ ${path.relative(configDir, targetsPath)}`);

  // ── Scaffold mode: generate the full recon suite ──
  if (options.scaffold) {
    await generateScaffold(config, contexts, managed, baseDir, configDir, options.forgeOut || 'out');
  } else {
    // Print integration instructions
    console.log('\n── Next steps ──');
    console.log('1. Add manager imports and inheritance to Setup.sol:');
    for (const ctx of contexts) {
      console.log(`     import {${ctx.managerName}} from "./managers/${ctx.managerName}.sol";`);
    }
    console.log(`     // Setup is ... , ${contexts.map(c => c.managerName).join(', ')} { ... }`);
    console.log('2. Add ContractManagersTargets to TargetFunctions.sol inheritance');
    console.log('3. Fill in TODO(LLM) markers — struct types, post-deploy wiring, factory calls');
    console.log('4. Run `forge build` to check compilation');
    console.log('\nTip: Use --scaffold to generate the complete recon suite (Setup.sol, TargetFunctions.sol, etc.)');
  }
}

async function generateScaffold(
  config: ConfigSpec,
  managerContexts: ManagerContext[],
  managedContracts: Set<string>,
  baseDir: string,
  configDir: string,
  forgeOutDir: string,
) {
  // ── Load build output for ABI extraction ──
  let buildOutput: any = null;
  const mockContracts = Object.entries(config.contracts).filter(
    ([, spec]) => spec.classification === 'mock' && spec.mockInterface,
  );

  if (mockContracts.length > 0) {
    try {
      const buildInfo = await loadLatestBuildInfo(configDir, forgeOutDir);
      buildOutput = buildInfo.buildOutput;
    } catch (e: any) {
      console.warn(`  ⚠ Could not load build-info from ${forgeOutDir}: ${e.message}`);
      console.warn(`    Run 'forge build --build-info' first, or pass --forge-out <dir>`);
    }
  }

  // ── Generate mocks from ABIs ──
  const mockResults: MockGenerationResult[] = [];
  const mocksDir = path.join(baseDir, 'mocks');
  const targetsDir = path.join(baseDir, 'targets');

  for (const [name, spec] of mockContracts) {
    await fs.mkdir(mocksDir, { recursive: true });

    try {
      if (!buildOutput) {
        throw new Error('No build-info available. Run "forge build --build-info" first.');
      }

      // Extract interface name from the mockInterface path filename
      const interfaceFileName = path.basename(spec.mockInterface!, '.sol');
      const abi = findAbiInBuildOutput(buildOutput, interfaceFileName, spec.mockInterface);

      if (!abi || abi.length === 0) {
        throw new Error(
          `ABI not found for "${interfaceFileName}" (from ${spec.mockInterface}). ` +
          `Ensure the interface is compiled in the forge output.`
        );
      }

      const result = generateMockFromAbi(abi, name);
      mockResults.push(result);

      // Write mock contract
      const mockPath = path.join(mocksDir, `${name}.sol`);
      await fs.writeFile(mockPath, result.mockSolidity);
      console.log(`  ✓ ${path.relative(configDir, mockPath)}`);

      // Write mock targets
      await fs.mkdir(targetsDir, { recursive: true });
      const mockTargetsPath = path.join(targetsDir, `${name}Targets.sol`);
      await fs.writeFile(mockTargetsPath, result.targetsSolidity);
      console.log(`  ✓ ${path.relative(configDir, mockTargetsPath)}`);
    } catch (e: any) {
      console.warn(`  ⚠ Failed to generate mock for ${name}: ${e.message}`);
    }
  }

  // Separate contracts into singletons (deployed once) vs managed (via managers)
  const singletons: SingletonContract[] = [];
  const deploymentOrder = config.deploymentOrder || Object.keys(config.contracts);
  const generatedMockNames = new Set(mockResults.map(m => m.mockName));

  for (const name of deploymentOrder) {
    if (managedContracts.has(name)) continue; // handled by managers
    const spec = config.contracts[name];
    if (!spec) continue;
    if (spec.classification === 'discard') continue;

    // Mocks with mockInterface are now generated — update their file path
    const file = generatedMockNames.has(name)
      ? `test/recon/mocks/${name}.sol`
      : spec.file;

    singletons.push({
      name,
      camelName: camel(name),
      file,
      ctorArgs: buildSingletonConstructorArgs(spec, managedContracts),
      classification: spec.classification,
    });
  }

  // Generate Setup.sol
  const setupContent = scaffoldSetupTemplate({
    managers: managerContexts,
    singletons,
    assets: config.assets,
    actors: config.actors,
  });
  const setupPath = path.join(baseDir, 'Setup.sol');
  await fs.writeFile(setupPath, setupContent);
  console.log(`  ✓ ${path.relative(configDir, setupPath)}`);

  // Generate TargetFunctions.sol — include mock targets in inheritance
  const tfContent = scaffoldTargetFunctionsTemplate({ mocks: mockResults });
  const tfPath = path.join(baseDir, 'TargetFunctions.sol');
  await fs.writeFile(tfPath, tfContent);
  console.log(`  ✓ ${path.relative(configDir, tfPath)}`);

  // Generate BeforeAfter.sol
  const baContent = beforeAfterTemplate({});
  const baPath = path.join(baseDir, 'BeforeAfter.sol');
  await fs.writeFile(baPath, baContent);
  console.log(`  ✓ ${path.relative(configDir, baPath)}`);

  // Generate Properties.sol
  const propContent = propertiesTemplate({});
  const propPath = path.join(baseDir, 'Properties.sol');
  await fs.writeFile(propPath, propContent);
  console.log(`  ✓ ${path.relative(configDir, propPath)}`);

  // Generate ManagersTargets.sol (actor/asset switching)
  const mtContent = managersTargetsTemplate({});
  const mtPath = path.join(targetsDir, 'ManagersTargets.sol');
  await fs.mkdir(targetsDir, { recursive: true });
  await fs.writeFile(mtPath, mtContent);
  console.log(`  ✓ ${path.relative(configDir, mtPath)}`);

  // Generate DoomsdayTargets.sol
  const ddContent = doomsdayTargetsTemplate({});
  const ddPath = path.join(targetsDir, 'DoomsdayTargets.sol');
  await fs.writeFile(ddPath, ddContent);
  console.log(`  ✓ ${path.relative(configDir, ddPath)}`);

  // Generate CryticTester.sol
  const ctContent = cryticTesterTemplate({
    cryticTesterName: 'CryticTester',
  });
  const ctPath = path.join(baseDir, 'CryticTester.sol');
  await fs.writeFile(ctPath, ctContent);
  console.log(`  ✓ ${path.relative(configDir, ctPath)}`);

  // Generate CryticToFoundry.sol
  const cfContent = cryticToFoundryTemplate({
    cryticToFoundryName: 'CryticToFoundry',
  });
  const cfPath = path.join(baseDir, 'CryticToFoundry.sol');
  await fs.writeFile(cfPath, cfContent);
  console.log(`  ✓ ${path.relative(configDir, cfPath)}`);

  // Generate echidna.yaml and medusa.json at project root
  const echidnaContent = echidnaConfigTemplate({ corpusDir: 'echidna' });
  const echidnaPath = path.join(configDir, 'echidna.yaml');
  await fs.writeFile(echidnaPath, echidnaContent);
  console.log(`  ✓ echidna.yaml`);

  const medusaContent = medusaConfigTemplate({ cryticTesterName: 'CryticTester' });
  const medusaPath = path.join(configDir, 'medusa.json');
  await fs.writeFile(medusaPath, medusaContent);
  console.log(`  ✓ medusa.json`);

  // Generate empty SelectorStorage.sol
  const ssContent = `// SPDX-License-Identifier: GPL-2.0
pragma solidity ^0.8.0;

/// @notice Selector constants for operation tracking
/// @dev Add selectors as you add target functions
library SelectorStorage {
    // TODO: Add selector constants
    // bytes4 constant CONTRACT_FUNCTION = bytes4(keccak256("functionName(type1,type2)"));
}
`;
  const ssPath = path.join(baseDir, 'SelectorStorage.sol');
  await fs.writeFile(ssPath, ssContent);
  console.log(`  ✓ ${path.relative(configDir, ssPath)}`);

  console.log('\n── Scaffold complete ──');
  if (mockResults.length > 0) {
    console.log(`Generated ${mockResults.length} mock(s): ${mockResults.map(m => m.mockName).join(', ')}`);
  }
  console.log('1. Fill in TODO(LLM) markers — struct types, post-deploy wiring, factory calls');
  console.log('2. Run `forge build` to check compilation');
  console.log('3. Add target function handlers and properties');
}
