import * as fs from 'fs/promises';
import * as path from 'path';
import { camel, snake, pascal } from 'case';
import { contractManagerTemplate } from './templates/managers/contract-manager';
import { contractManagersTargetsTemplate } from './templates/managers/managers-handler-targets';
import { scaffoldSetupTemplate } from './templates/managers/scaffold-setup';
import { scaffoldTargetFunctionsTemplate } from './templates/managers/scaffold-target-functions';
import { targetsTemplate } from './templates/targets/targets';
import { generateMockFromAbi, findAbiInBuildOutput, MockGenerationResult } from './mock-generator';
import { loadLatestBuildInfo, buildExportedSymbolsMap, SymbolsInfo } from './utils';
import { Actor, Mode, Abi, FunctionDefinitionParams, ReconConfigContract, ClampedFunctionDef } from './types';
import { loadLinkingConfig, buildClampedFunctions } from './linking';
import {
  beforeAfterTemplate,
  propertiesTemplate,
  cryticTesterTemplate,
  cryticToFoundryTemplate,
  managersTargetsTemplate,
  doomsdayTargetsTemplate,
  echidnaConfigTemplate,
  medusaConfigTemplate,
  selectorStorageTemplate,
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
  solExpr: string;      // expression for the caller (e.g. "_getActor()")
  solType: string;
  isPassthrough: boolean; // true → becomes a _newX() signature param
}

interface StructGroup {
  prefix: string;      // e.g. "_feeInfo"
  members: Array<{
    field: string;      // e.g. "exitFeeBps"
    solExpr: string;
    solType: string;
    description: string;
    isPassthrough: boolean;
  }>;
}

// Passthrough param: a deduplicated parameter that becomes part of _newX() signature
interface PassthroughParam {
  paramVar: string;     // e.g. "owner_"
  solType: string;      // "address"
  callerExpr: string;   // "_getActor()" — expression for ContractManagersTargets
}

// Struct type info resolved from build-info
interface StructTypeInfo {
  prefix: string;       // e.g. "_feeInfo"
  typeName: string;     // e.g. "FeeInfo" or "" if unknown
  importPath: string;   // e.g. "src/contracts/types/shared.sol"
}

interface ManagerContext {
  contractName: string;               // e.g. "BorrowController"
  managerName: string;                // e.g. "ReconBorrowControllerManager"
  camelName: string;                  // e.g. "borrowController"
  snakeName: string;                  // e.g. "borrow_controller"
  hasFactory: boolean;                // true if a "creates" relation targets this contract
  isMock: boolean;                    // true if classification is "mock"
  file: string;                       // source file path

  // Pre-built code strings for the template
  importLines: string[];              // additional import lines (contract, struct types, mock)
  newFuncSignature: string;           // "(address owner_, address spineVault_)" or "()"
  newFuncBody: string;                // full body: struct construction + new Contract(...)
  passthroughParams: PassthroughParam[]; // for ContractManagersTargets call
  callerCallArgs: string;             // "arg1, arg2, arg3" for ContractManagersTargets

  // Legacy fields kept for backward compat with non-scaffold mode
  flatParams: ResolvedParam[];
  structGroups: StructGroup[];
  unresolvedParams: ResolvedParam[];
  allParamsOrdered: string[];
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
      return 'uint256';
    case 'unset':
    default:
      return 'address';
  }
}

/**
 * Determine if a param kind is "passthrough" — meaning it should become
 * a _newX() function parameter rather than being called inline.
 * Only concrete values stay inline; everything else (getters, state vars, unknowns)
 * becomes a parameter to avoid diamond inheritance issues.
 */
function isPassthroughKind(kind: string): boolean {
  return kind !== 'concrete';
}

/**
 * Map a single constructor arg's kind to a Solidity expression.
 * The expression is what the CALLER (ContractManagersTargets / Setup) uses.
 */
export function resolveParam(
  paramName: string,
  spec: ParamSpec,
  managedContracts: Set<string>,
  actors?: Array<{ name: string }>,
): ResolvedParam {
  const solType = inferSolType(spec);
  const passthrough = isPassthroughKind(spec.kind);

  switch (spec.kind) {
    case 'asset':
      return { name: paramName, solExpr: '_getAsset()', solType: 'address', isPassthrough: passthrough };

    case 'actor': {
      // Parse actor name from description: "Actor: FeeRecipient" → "FeeRecipient"
      const actorMatch = spec.description.match(/^Actor:\s*(.+)/);
      if (actorMatch && actors) {
        const actorName = actorMatch[1].trim();
        const actorIdx = actors.findIndex(a => a.name === actorName);
        if (actorIdx >= 0) {
          // Matches the address encoding in scaffold-setup.ts: address(0x{index}1)
          return { name: paramName, solExpr: `address(0x${actorIdx}1)`, solType: 'address', isPassthrough: false };
        }
      }
      // Fallback: generic actor
      return { name: paramName, solExpr: '_getActor()', solType: 'address', isPassthrough: passthrough };
    }

    case 'contractAddress': {
      // Extract contract name from description: "Address of SomeContract"
      const match = spec.description.match(/Address of (.+)/);
      const contractName = match ? match[1].trim() : '';
      if (contractName && managedContracts.has(contractName)) {
        return { name: paramName, solExpr: `_get${contractName}()`, solType: 'address', isPassthrough: passthrough };
      }
      if (contractName) {
        const instanceVar = camel(contractName);
        return { name: paramName, solExpr: `address(${instanceVar})`, solType: 'address', isPassthrough: passthrough };
      }
      return { name: paramName, solExpr: `address(0) /* TODO(LLM): ${spec.description} */`, solType: 'address', isPassthrough: passthrough };
    }

    case 'relatedContract':
      return { name: paramName, solExpr: `address(0) /* TODO(LLM): related contract */`, solType: 'address', isPassthrough: passthrough };

    case 'concrete': {
      const desc = spec.description;
      // Extract just the value part (before any bounds info)
      const valuePart = desc.split(' (bounds:')[0].trim();
      if (/^true$/i.test(valuePart)) return { name: paramName, solExpr: 'true', solType: 'bool', isPassthrough: false };
      if (/^false$/i.test(valuePart)) return { name: paramName, solExpr: 'false', solType: 'bool', isPassthrough: false };
      if (/^0x/i.test(valuePart)) return { name: paramName, solExpr: valuePart, solType: 'address', isPassthrough: false };
      // Quoted string
      if (valuePart.startsWith('"') || valuePart.startsWith("'")) {
        const cleaned = valuePart.replace(/^["']|["']$/g, '');
        return { name: paramName, solExpr: `"${cleaned}"`, solType: 'string memory', isPassthrough: false };
      }
      // Number
      if (/^\d/.test(valuePart)) {
        return { name: paramName, solExpr: valuePart, solType, isPassthrough: false };
      }
      // Treat remaining values as string literals (e.g. unquoted names/symbols)
      return { name: paramName, solExpr: `"${valuePart}"`, solType: 'string memory', isPassthrough: false };
    }

    case 'constant': {
      return { name: paramName, solExpr: spec.description, solType, isPassthrough: passthrough };
    }

    case 'viewFunction': {
      return { name: paramName, solExpr: spec.description, solType, isPassthrough: passthrough };
    }

    case 'unset':
    default:
      return { name: paramName, solExpr: paramName, solType, isPassthrough: true };
  }
}

/**
 * Derive a parameter variable name for a passthrough param.
 * - For contractAddress: uses the contract name (e.g. "chainlinkOracle_")
 * - For flat params: strips leading underscore, adds trailing underscore (e.g. "_owner" → "owner_")
 * - For struct members: uses the field name (e.g. "_debtTokenPriceFeed.priceFeed" → "priceFeed_")
 */
function deriveParamVar(name: string, spec: ParamSpec): string {
  // For contract addresses, prefer the contract name
  if (spec.kind === 'contractAddress') {
    const match = spec.description.match(/Address of (.+)/);
    if (match) return camel(match[1]) + '_';
  }
  // Strip dot-notation prefix
  const dotIdx = name.indexOf('.');
  const baseName = dotIdx > 0 ? name.slice(dotIdx + 1) : name;
  // Strip leading underscore, add trailing
  const clean = baseName.startsWith('_') ? baseName.slice(1) : baseName;
  return camel(clean) + '_';
}

/**
 * Collect and deduplicate passthrough params from both flat params and struct members.
 * Returns a map from solExpr → PassthroughParam.
 */
function collectPassthroughParams(
  flatParams: ResolvedParam[],
  structGroups: StructGroup[],
  args: Record<string, ParamSpec>,
): { params: PassthroughParam[]; exprToVar: Map<string, string> } {
  const exprToVar = new Map<string, string>();
  const params: PassthroughParam[] = [];
  const usedVarNames = new Set<string>();

  function addParam(solExpr: string, solType: string, paramName: string, spec: ParamSpec) {
    if (exprToVar.has(solExpr)) return; // already deduped
    let varName = deriveParamVar(paramName, spec);
    // Ensure unique var name
    if (usedVarNames.has(varName)) {
      let suffix = 2;
      while (usedVarNames.has(`${varName.slice(0, -1)}${suffix}_`)) suffix++;
      varName = `${varName.slice(0, -1)}${suffix}_`;
    }
    usedVarNames.add(varName);
    exprToVar.set(solExpr, varName);
    params.push({ paramVar: varName, solType, callerExpr: solExpr });
  }

  // Process flat params first
  for (const p of flatParams) {
    if (p.isPassthrough) {
      addParam(p.solExpr, p.solType, p.name, args[p.name]);
    }
  }

  // Process struct members
  for (const group of structGroups) {
    for (const m of group.members) {
      if (m.isPassthrough) {
        const fullName = `${group.prefix}.${m.field}`;
        addParam(m.solExpr, m.solType, fullName, args[fullName]);
      }
    }
  }

  return { params, exprToVar };
}

/**
 * Look up constructor ABI for a contract in the build output.
 * Returns a map from param name → { typeName, importPath } for tuple params.
 */
function resolveStructTypesFromBuildInfo(
  contractName: string,
  contractSpec: ContractSpec,
  buildOutput: any,
  symbolsInfo: SymbolsInfo,
): Map<string, StructTypeInfo> {
  const result = new Map<string, StructTypeInfo>();
  if (!buildOutput?.contracts) return result;

  const contracts = buildOutput.contracts;
  let constructorAbi: any = null;

  // Find the contract's ABI by file path + name
  for (const [filePath, fileContracts] of Object.entries<any>(contracts)) {
    if (contractSpec.file && !filePath.endsWith(contractSpec.file)) continue;
    const data = fileContracts?.[contractName];
    if (data?.abi) {
      constructorAbi = data.abi.find((entry: any) => entry.type === 'constructor');
      break;
    }
  }

  if (!constructorAbi?.inputs) return result;

  for (const input of constructorAbi.inputs) {
    if (input.type === 'tuple' || input.type?.startsWith('tuple')) {
      const internalType = input.internalType || '';
      const typeName = internalType.replace(/^struct\s+/, '').trim();
      if (typeName) {
        // Handle dotted types like "IContract.StructName" — the file-level type is the prefix
        const dotIdx = typeName.indexOf('.');
        const lookupName = dotIdx > 0 ? typeName.substring(0, dotIdx) : typeName;
        const importPath = symbolsInfo.definedIn.get(lookupName) || symbolsInfo.definedIn.get(typeName) || '';
        result.set(input.name, { prefix: input.name, typeName, importPath });
      }
    }
  }

  return result;
}

/**
 * Build the complete _newX() function body code.
 * Generates struct construction blocks + constructor call.
 */
function buildNewFuncBody(
  contractName: string,
  args: Record<string, ParamSpec>,
  flatParams: ResolvedParam[],
  structGroups: StructGroup[],
  structTypes: Map<string, StructTypeInfo>,
  exprToVar: Map<string, string>,
  hasFactory: boolean,
): string {
  const lines: string[] = [];
  const indent = '        ';

  // Generate struct construction blocks
  for (const group of structGroups) {
    const typeInfo = structTypes.get(group.prefix);
    const typeName = typeInfo?.typeName || `TODO_StructType /* TODO(LLM): struct type for ${group.prefix} */`;
    const varName = group.prefix.startsWith('_') ? group.prefix.slice(1) : group.prefix;
    const varNameSafe = camel(varName) + '_';

    lines.push(`${indent}${typeName} memory ${varNameSafe} = ${typeName}({`);
    for (let i = 0; i < group.members.length; i++) {
      const m = group.members[i];
      // If passthrough, use the param variable; otherwise use inline value
      const value = m.isPassthrough
        ? (exprToVar.get(m.solExpr) || m.solExpr)
        : m.solExpr;
      const comma = i < group.members.length - 1 ? ',' : '';
      lines.push(`${indent}    ${m.field}: ${value}${comma}`);
    }
    lines.push(`${indent}});`);
    lines.push('');
  }

  if (hasFactory) {
    lines.push(`${indent}// NOTE: This contract has a factory "creates" relation.`);
    lines.push(`${indent}// Consider using factory.create(...) instead of new ${contractName}(...)`);
  }

  // Build constructor call args in original param order
  const allKeys = Object.keys(args);
  const constructorArgs: string[] = [];
  const emittedPrefixes = new Set<string>();
  const flatMap = new Map(flatParams.map(p => [p.name, p]));

  let i = 0;
  while (i < allKeys.length) {
    const key = allKeys[i];
    const dotIdx = key.indexOf('.');
    if (dotIdx > 0) {
      const prefix = key.slice(0, dotIdx);
      if (!emittedPrefixes.has(prefix)) {
        emittedPrefixes.add(prefix);
        // Use the struct variable name
        const varName = prefix.startsWith('_') ? prefix.slice(1) : prefix;
        constructorArgs.push(camel(varName) + '_');
        // Skip all keys with this prefix
        while (i < allKeys.length && allKeys[i].startsWith(prefix + '.')) i++;
        continue;
      }
    } else {
      const flat = flatMap.get(key);
      if (flat) {
        if (flat.isPassthrough) {
          // Use the passthrough variable
          constructorArgs.push(exprToVar.get(flat.solExpr) || flat.solExpr);
        } else {
          // Inline concrete value
          constructorArgs.push(flat.solExpr);
        }
      } else {
        constructorArgs.push(`0 /* TODO: ${key} */`);
      }
    }
    i++;
  }

  // Format constructor call
  if (constructorArgs.length === 0) {
    lines.push(`${indent}address instance_ = address(new ${contractName}());`);
  } else {
    lines.push(`${indent}address instance_ = address(new ${contractName}(`);
    lines.push(`${indent}    ${constructorArgs.join(',\n' + indent + '    ')}`);
    lines.push(`${indent}));`);
  }

  return lines.join('\n');
}

/**
 * Build full template context for one managed contract.
 */
export function buildTemplateContext(
  contractName: string,
  contractSpec: ContractSpec,
  managedContracts: Set<string>,
  config: ConfigSpec,
  buildOutput?: any,
  symbolsInfo?: SymbolsInfo,
): ManagerContext {
  const args = contractSpec.constructorArgs || {};
  const { flat, groups } = groupConstructorParams(args);
  const isMock = contractSpec.classification === 'mock';

  // Resolve flat params
  const flatParams: ResolvedParam[] = flat.map(name =>
    resolveParam(name, args[name], managedContracts, config.actors)
  );

  // Build struct groups with passthrough info
  const structGroups: StructGroup[] = [];
  for (const [prefix, members] of groups) {
    structGroups.push({
      prefix,
      members: members.map(m => {
        const resolved = resolveParam(m.paramName, m.spec, managedContracts, config.actors);
        return {
          field: m.field,
          solExpr: resolved.solExpr,
          solType: resolved.solType,
          description: m.spec.description,
          isPassthrough: resolved.isPassthrough,
        };
      }),
    });
  }

  // Collect and deduplicate passthrough params
  const { params: passthroughParams, exprToVar } = collectPassthroughParams(
    flatParams, structGroups, args
  );

  // Resolve struct types from build-info if available
  let structTypes = new Map<string, StructTypeInfo>();
  if (buildOutput && symbolsInfo) {
    structTypes = resolveStructTypesFromBuildInfo(
      contractName, contractSpec, buildOutput, symbolsInfo
    );
  }

  // Build import lines
  const importLines: string[] = [];

  // Contract import
  if (isMock) {
    importLines.push(`import {${contractName}} from "../mocks/${contractName}.sol";`);
  } else if (contractSpec.file) {
    importLines.push(`import {${contractName}} from "${contractSpec.file}";`);
  }

  // Struct type imports (deduplicated by path)
  const importedPaths = new Set<string>();
  for (const [, info] of structTypes) {
    if (info.importPath && !importedPaths.has(info.importPath)) {
      importedPaths.add(info.importPath);
      // Collect all type names from this path
      const typesFromPath = [...structTypes.values()]
        .filter(s => s.importPath === info.importPath)
        .map(s => {
          // Handle dotted types like "IContract.StructName" — import the prefix
          const dotIdx = s.typeName.indexOf('.');
          return dotIdx > 0 ? s.typeName.substring(0, dotIdx) : s.typeName;
        });
      const uniqueTypes = [...new Set(typesFromPath)];
      importLines.push(`import {${uniqueTypes.join(', ')}} from "${info.importPath}";`);
    }
  }

  // Build _newX() signature
  const newFuncSignature = passthroughParams.length > 0
    ? passthroughParams.map(p => `${p.solType} ${p.paramVar}`).join(', ')
    : '';

  // Build _newX() body
  const hasFactory = config.relations.some(
    r => r.target === contractName && r.type === 'creates'
  );
  const newFuncBody = buildNewFuncBody(
    contractName, args, flatParams, structGroups, structTypes, exprToVar, hasFactory
  );

  // Build caller args for ContractManagersTargets
  const callerCallArgs = passthroughParams.map(p => p.callerExpr).join(', ');

  // Legacy: collect unresolved params (now superseded by passthroughParams)
  const unresolvedParams = flatParams.filter(p => p.isPassthrough);

  return {
    contractName,
    managerName: `Recon${contractName}Manager`,
    camelName: camel(contractName),
    snakeName: snake(contractName),
    hasFactory,
    isMock,
    file: contractSpec.file,
    importLines,
    newFuncSignature,
    newFuncBody,
    passthroughParams,
    callerCallArgs,
    flatParams,
    structGroups,
    unresolvedParams,
    allParamsOrdered: Object.keys(args),
  };
}

/**
 * Detect cyclic dependencies between managed contracts.
 */
function detectCycles(contexts: ManagerContext[], config: ConfigSpec): string[][] {
  const cycles: string[][] = [];

  for (const ctx of contexts) {
    for (const otherCtx of contexts) {
      if (ctx.contractName >= otherCtx.contractName) continue;
      const aRefsB = ctx.callerCallArgs.includes(`_get${otherCtx.contractName}()`);
      const bRefsA = otherCtx.callerCallArgs.includes(`_get${ctx.contractName}()`);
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
  dependsOnManaged: boolean; // true if constructor refs a managed contract
}

/**
 * Build the constructor call arguments for a singleton (non-managed) contract.
 * Also resolves struct params using build-info when available.
 */
function buildSingletonConstructorArgs(
  contractName: string,
  contractSpec: ContractSpec,
  managedContracts: Set<string>,
  buildOutput?: any,
  symbolsInfo?: SymbolsInfo,
  actors?: Array<{ name: string }>,
): string {
  const args = contractSpec.constructorArgs || {};
  if (Object.keys(args).length === 0) return '';

  const { flat, groups } = groupConstructorParams(args);

  // Resolve struct types from build-info
  let structTypes = new Map<string, StructTypeInfo>();
  if (buildOutput && symbolsInfo) {
    structTypes = resolveStructTypesFromBuildInfo(
      contractName, contractSpec, buildOutput, symbolsInfo
    );
  }

  const parts: string[] = [];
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
          const typeInfo = structTypes.get(prefix);
          if (typeInfo?.typeName) {
            // Build proper struct literal
            const memberParts = group.map(m => {
              const resolved = resolveParam(m.paramName, m.spec, managedContracts, actors);
              return `${m.field}: ${resolved.solExpr}`;
            }).join(', ');
            parts.push(`${typeInfo.typeName}({${memberParts}})`);
          } else {
            // Fallback: TODO marker with hints
            const memberHints = group.map(m => {
              const resolved = resolveParam(m.paramName, m.spec, managedContracts, actors);
              return `.${m.field} = ${resolved.solExpr}`;
            }).join(', ');
            parts.push(`0 /* TODO(LLM): struct ${prefix} -- { ${memberHints} } */`);
          }
        }
        while (i < allKeys.length && allKeys[i].startsWith(prefix + '.')) i++;
        continue;
      }
    } else {
      const resolved = resolveParam(key, args[key], managedContracts, actors);
      parts.push(resolved.isPassthrough && resolved.solExpr.includes('TODO') ? `0 /* TODO(LLM): ${key} */` : resolved.solExpr);
    }
    i++;
  }
  return parts.join(', ');
}

/**
 * Check if a singleton contract depends on any managed contracts.
 */
function singletonDependsOnManaged(
  contractSpec: ContractSpec,
  managedContracts: Set<string>,
): boolean {
  for (const [, spec] of Object.entries(contractSpec.constructorArgs || {})) {
    if (spec.kind === 'contractAddress') {
      const match = spec.description.match(/Address of (.+)/);
      const name = match ? match[1].trim() : '';
      if (name && managedContracts.has(name)) return true;
    }
  }
  return false;
}

/**
 * Topological sort of managed contracts based on their inter-dependencies.
 * A managed contract depends on another if its constructor args reference it.
 */
function topoSortManaged(contexts: ManagerContext[]): ManagerContext[] {
  const nameToCtx = new Map(contexts.map(c => [c.contractName, c]));
  const managedNames = new Set(contexts.map(c => c.contractName));

  // Build dependency edges: A depends on B if A's caller args include _getB()
  const deps = new Map<string, Set<string>>();
  for (const ctx of contexts) {
    const myDeps = new Set<string>();
    for (const other of managedNames) {
      if (other !== ctx.contractName && ctx.callerCallArgs.includes(`_get${other}()`)) {
        myDeps.add(other);
      }
    }
    deps.set(ctx.contractName, myDeps);
  }

  // Kahn's algorithm
  const sorted: ManagerContext[] = [];
  const inDegree = new Map<string, number>();
  for (const name of managedNames) {
    inDegree.set(name, 0);
  }
  for (const [, d] of deps) {
    for (const dep of d) {
      inDegree.set(dep, (inDegree.get(dep) || 0) + 1);
    }
  }

  // Wait, this is reversed. If A depends on B, B should come first.
  // Reset and compute correctly: if A depends on B, then B has no extra in-degree from this edge.
  // Actually: inDegree[A]++ for each B that A depends on. Then nodes with inDegree=0 go first.
  const inDeg = new Map<string, number>();
  for (const name of managedNames) inDeg.set(name, 0);
  for (const [name, d] of deps) {
    inDeg.set(name, d.size);
  }

  const queue: string[] = [];
  for (const [name, deg] of inDeg) {
    if (deg === 0) queue.push(name);
  }

  while (queue.length > 0) {
    const name = queue.shift()!;
    sorted.push(nameToCtx.get(name)!);
    // Remove this node from others' dependencies
    for (const [other, d] of deps) {
      if (d.has(name)) {
        d.delete(name);
        inDeg.set(other, (inDeg.get(other) || 0) - 1);
        if (inDeg.get(other) === 0) queue.push(other);
      }
    }
  }

  // If there are cycles, append remaining in original order
  if (sorted.length < contexts.length) {
    for (const ctx of contexts) {
      if (!sorted.includes(ctx)) sorted.push(ctx);
    }
  }

  return sorted;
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
    console.log('No N>1 relations found in config -- no managers to generate.');
    return;
  }

  console.log(`Found ${managed.size} contract(s) needing managers: ${[...managed].join(', ')}`);

  // Load build-info if scaffold mode (needed for struct type resolution + mocks)
  const configDir = path.dirname(configPath);
  let buildOutput: any = null;
  let symbolsInfo: SymbolsInfo | undefined;
  if (options.scaffold) {
    const forgeOut = options.forgeOut || 'out';
    const buildInfoDir = path.join(configDir, forgeOut, 'build-info');
    try {
      const entries = await fs.readdir(buildInfoDir);
      const jsonFiles = entries.filter(f => f.endsWith('.json'));
      // Sort by size descending (largest = most complete)
      const fileStats = await Promise.all(jsonFiles.map(async f => ({
        name: f,
        path: path.join(buildInfoDir, f),
        size: (await fs.stat(path.join(buildInfoDir, f))).size,
      })));
      fileStats.sort((a, b) => b.size - a.size);

      for (const f of fileStats) {
        try {
          const raw = await fs.readFile(f.path, 'utf-8');
          const parsed = JSON.parse(raw);
          const output = parsed.output || parsed;
          if (output?.contracts && Object.keys(output.contracts).length > 0) {
            buildOutput = output;
            symbolsInfo = buildExportedSymbolsMap(buildOutput);
            break;
          }
        } catch { /* skip invalid files */ }
      }
      if (!buildOutput) {
        console.warn(`  Warning: No build-info file with contracts found in ${buildInfoDir}`);
        console.warn(`    Struct types will use TODO markers. Run 'forge build --build-info' for full resolution.`);
      }
    } catch (e: any) {
      console.warn(`  Warning: Could not read build-info dir: ${e.message}`);
      console.warn(`    Struct types will use TODO markers. Run 'forge build --build-info' for full resolution.`);
    }
  }

  // Build contexts for contracts that exist in the config
  const contexts: ManagerContext[] = [];
  for (const name of managed) {
    const contractSpec = config.contracts[name];
    if (!contractSpec) {
      console.warn(`  Warning: Contract "${name}" is referenced in relations but not found in contracts config -- skipping.`);
      continue;
    }
    contexts.push(buildTemplateContext(name, contractSpec, managed, config, buildOutput, symbolsInfo));
  }

  if (contexts.length === 0) {
    console.log('No contracts with config entries found -- nothing to generate.');
    return;
  }

  // Detect cycles
  const cycles = detectCycles(contexts, config);
  if (cycles.length > 0) {
    console.warn('\nWarning: Cyclic dependencies detected between managed contracts:');
    for (const [a, b] of cycles) {
      console.warn(`  ${a} <-> ${b} -- review deploy ordering in setup`);
    }
    console.warn('');
  }

  // Determine output directory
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
    console.log(`  + ${path.relative(configDir, filePath)}`);
  }

  // Generate ContractManagersTargets.sol
  const targetsContent = contractManagersTargetsTemplate({
    managers: contexts,
  });
  const targetsPath = path.join(targetsDir, 'ContractManagersTargets.sol');
  await fs.writeFile(targetsPath, targetsContent);
  console.log(`  + ${path.relative(configDir, targetsPath)}`);

  // ── Scaffold mode: generate the full recon suite ──
  if (options.scaffold) {
    await generateScaffold(config, contexts, managed, baseDir, configDir, buildOutput, symbolsInfo);
  } else {
    console.log('\n-- Next steps --');
    console.log('1. Add manager imports and inheritance to Setup.sol:');
    for (const ctx of contexts) {
      console.log(`     import {${ctx.managerName}} from "./managers/${ctx.managerName}.sol";`);
    }
    console.log(`     // Setup is ... , ${contexts.map(c => c.managerName).join(', ')} { ... }`);
    console.log('2. Add ContractManagersTargets to TargetFunctions.sol inheritance');
    console.log('3. Fill in TODO(LLM) markers');
    console.log('4. Run `forge build` to check compilation');
    console.log('\nTip: Use --scaffold to generate the complete recon suite');
  }
}

async function generateScaffold(
  config: ConfigSpec,
  managerContexts: ManagerContext[],
  managedContracts: Set<string>,
  baseDir: string,
  configDir: string,
  buildOutput: any,
  symbolsInfo?: SymbolsInfo,
) {
  // ── Generate mocks from ABIs ──
  const mockContracts = Object.entries(config.contracts).filter(
    ([, spec]) => spec.classification === 'mock' && spec.mockInterface,
  );

  const mockResults: MockGenerationResult[] = [];
  const mocksDir = path.join(baseDir, 'mocks');
  const targetsDir = path.join(baseDir, 'targets');

  // Accumulate all FunctionDefinitionParams for SelectorStorage generation
  const allFunctionParams: FunctionDefinitionParams[] = [];

  for (const [name, spec] of mockContracts) {
    await fs.mkdir(mocksDir, { recursive: true });

    try {
      if (!buildOutput) {
        throw new Error('No build-info available. Run "forge build --build-info" first.');
      }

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

      const mockPath = path.join(mocksDir, `${name}.sol`);
      await fs.writeFile(mockPath, result.mockSolidity);
      console.log(`  + ${path.relative(configDir, mockPath)}`);

      await fs.mkdir(targetsDir, { recursive: true });
      const mockTargetsPath = path.join(targetsDir, `${name}Targets.sol`);
      await fs.writeFile(mockTargetsPath, result.targetsSolidity);
      console.log(`  + ${path.relative(configDir, mockTargetsPath)}`);
    } catch (e: any) {
      console.warn(`  Warning: Failed to generate mock for ${name}: ${e.message}`);
    }
  }

  // ── Generate target files for managed "full" contracts ──
  const managedTargetNames: string[] = [];

  // Load recon.json for function configs
  const reconJsonPath = path.join(configDir, 'recon.json');
  let reconConfig: Record<string, ReconConfigContract> = {};
  try {
    const reconRaw = await fs.readFile(reconJsonPath, 'utf-8');
    reconConfig = JSON.parse(reconRaw);
  } catch {
    // recon.json not found — skip managed target generation
  }

  // Collect function params per contract first, then build clamped functions
  const fnParamsByContract: Record<string, { ctx: any; spec: ContractSpec; fnParams: FunctionDefinitionParams[] }> = {};

  if (buildOutput && Object.keys(reconConfig).length > 0) {
    for (const ctx of managerContexts) {
      if (ctx.isMock) continue; // mocks already have targets from mock-generator

      const spec = config.contracts[ctx.contractName];
      if (!spec || spec.classification !== 'full') continue;

      // Find recon.json entry for this contract (key format: "out/ContractName.sol/ContractName.json")
      const reconKey = Object.keys(reconConfig).find(k =>
        k.includes(`/${ctx.contractName}.sol/${ctx.contractName}.json`)
      );
      if (!reconKey) continue;

      const reconEntry = reconConfig[reconKey];
      if (reconEntry.enabled === false || !reconEntry.functions?.length) continue;

      // Look up contract ABI from build-info
      const contracts = buildOutput.contracts || {};
      let contractAbi: Abi[] | null = null;
      for (const [filePath, fileContracts] of Object.entries<any>(contracts)) {
        if (spec.file && !filePath.endsWith(spec.file)) continue;
        const data = fileContracts?.[ctx.contractName];
        if (data?.abi) {
          contractAbi = data.abi;
          break;
        }
      }
      if (!contractAbi) continue;

      // Build FunctionDefinitionParams for each function in recon.json
      const instanceExpr = `${ctx.contractName}(${ctx.camelName})`;
      const fnParams: FunctionDefinitionParams[] = [];

      for (const fnCfg of reconEntry.functions) {
        const fnName = fnCfg.signature.split('(')[0];
        const fnAbi = contractAbi.find((item: any) => {
          if (item.type !== 'function' || item.name !== fnName) return false;
          // Match by signature: try both raw types and internalType (struct names)
          const rawInputs = (item.inputs || []).map((i: any) => i.type);
          const richInputs = (item.inputs || []).map((i: any) =>
            i.internalType && i.internalType.startsWith('struct ')
              ? i.internalType.replace(/^struct\s+/, '')
              : i.type
          );
          const rawSig = `${item.name}(${rawInputs.join(',')})`;
          const richSig = `${item.name}(${richInputs.join(',')})`;
          return rawSig === fnCfg.signature || richSig === fnCfg.signature;
        }) as Abi | undefined;

        if (!fnAbi) continue;

        fnParams.push({
          contractName: ctx.contractName,
          contractPath: spec.file,
          functionName: fnAbi.name!,
          abi: fnAbi,
          actor: (fnCfg.actor as Actor) || Actor.ACTOR,
          mode: (fnCfg.mode as Mode) || Mode.NORMAL,
          separated: true,
          sig: fnCfg.signature,
          instanceExpr,
        });
      }

      if (fnParams.length === 0) continue;
      fnParamsByContract[ctx.contractName] = { ctx, spec, fnParams };
    }
  }

  // Load optional linking config for clamped handler generation
  const linkingConfig = await loadLinkingConfig(configDir, '');
  let clampedByContract: Record<string, ClampedFunctionDef[]> = {};
  if (linkingConfig && Object.keys(fnParamsByContract).length > 0) {
    const separatedByContract: Record<string, FunctionDefinitionParams[]> = {};
    for (const [contractName, data] of Object.entries(fnParamsByContract)) {
      separatedByContract[contractName] = data.fnParams;
    }
    clampedByContract = buildClampedFunctions(linkingConfig, separatedByContract, [], []);
    const totalClamped = Object.values(clampedByContract).flat().length;
    if (totalClamped > 0) {
      console.log(`  Built ${totalClamped} clamped handler(s) from linking config`);
    }
  }

  // Generate target files for each managed contract
  for (const [contractName, { ctx, spec, fnParams }] of Object.entries(fnParamsByContract)) {
    const clampedFunctions = clampedByContract[contractName] ?? [];
    const targetContent = targetsTemplate({
      contractName: ctx.contractName,
      path: spec.file,
      functions: fnParams,
      clampedFunctions,
      extraImports: [],
    });

    await fs.mkdir(targetsDir, { recursive: true });
    const targetPath = path.join(targetsDir, `${pascal(ctx.contractName)}Targets.sol`);
    await fs.writeFile(targetPath, targetContent);
    console.log(`  + ${path.relative(configDir, targetPath)}`);

    managedTargetNames.push(ctx.contractName);
    allFunctionParams.push(...fnParams);
  }

  // ── Build singletons and determine deployment order ──
  const deploymentOrder = config.deploymentOrder || Object.keys(config.contracts);
  const generatedMockNames = new Set(mockResults.map(m => m.mockName));

  const allSingletons: SingletonContract[] = [];
  for (const name of deploymentOrder) {
    if (managedContracts.has(name)) continue;
    const spec = config.contracts[name];
    if (!spec) continue;
    if (spec.classification === 'discard') continue;

    const file = generatedMockNames.has(name)
      ? `test/recon/mocks/${name}.sol`
      : spec.file;

    allSingletons.push({
      name,
      camelName: camel(name),
      file,
      ctorArgs: buildSingletonConstructorArgs(name, spec, managedContracts, buildOutput, symbolsInfo, config.actors),
      classification: spec.classification,
      dependsOnManaged: singletonDependsOnManaged(spec, managedContracts),
    });
  }

  // Split singletons: those that don't depend on managed → deploy first
  // Those that depend on managed → deploy after managed instances
  const singletonsBeforeManaged = allSingletons.filter(s => !s.dependsOnManaged);
  const singletonsAfterManaged = allSingletons.filter(s => s.dependsOnManaged);

  // Topologically sort managed contracts
  const sortedManagers = topoSortManaged(managerContexts);

  // Collect extra import lines for Setup.sol (struct types used by singletons)
  const setupExtraImports: string[] = [];
  if (buildOutput && symbolsInfo) {
    const importedPaths = new Set<string>();
    for (const s of allSingletons) {
      const spec = config.contracts[s.name];
      if (!spec) continue;
      const structTypes = resolveStructTypesFromBuildInfo(s.name, spec, buildOutput, symbolsInfo);
      for (const [, info] of structTypes) {
        if (info.importPath && !importedPaths.has(info.importPath)) {
          importedPaths.add(info.importPath);
          const typesFromPath = [...structTypes.values()]
            .filter(st => st.importPath === info.importPath)
            .map(st => {
              const dotIdx = st.typeName.indexOf('.');
              return dotIdx > 0 ? st.typeName.substring(0, dotIdx) : st.typeName;
            });
          const uniqueTypes = [...new Set(typesFromPath)];
          setupExtraImports.push(`import {${uniqueTypes.join(', ')}} from "${info.importPath}";`);
        }
      }
    }
  }

  // Generate Setup.sol
  const setupContent = scaffoldSetupTemplate({
    managers: sortedManagers,
    singletonsBeforeManaged,
    singletonsAfterManaged,
    singletons: [...singletonsBeforeManaged, ...singletonsAfterManaged],
    assets: config.assets,
    actors: config.actors,
    setupExtraImports,
    multiAsset: config.assets.length > 1,
  });
  const setupPath = path.join(baseDir, 'Setup.sol');
  await fs.writeFile(setupPath, setupContent);
  console.log(`  + ${path.relative(configDir, setupPath)}`);

  // Generate TargetFunctions.sol
  const tfContent = scaffoldTargetFunctionsTemplate({
    mocks: mockResults,
    managedTargets: managedTargetNames.map(name => ({ name })),
  });
  const tfPath = path.join(baseDir, 'TargetFunctions.sol');
  await fs.writeFile(tfPath, tfContent);
  console.log(`  + ${path.relative(configDir, tfPath)}`);

  // Generate BeforeAfter.sol
  const baContent = beforeAfterTemplate({});
  const baPath = path.join(baseDir, 'BeforeAfter.sol');
  await fs.writeFile(baPath, baContent);
  console.log(`  + ${path.relative(configDir, baPath)}`);

  // Generate Properties.sol
  const propContent = propertiesTemplate({});
  const propPath = path.join(baseDir, 'Properties.sol');
  await fs.writeFile(propPath, propContent);
  console.log(`  + ${path.relative(configDir, propPath)}`);

  // Generate ManagersTargets.sol
  const mtContent = managersTargetsTemplate({});
  const mtPath = path.join(targetsDir, 'ManagersTargets.sol');
  await fs.mkdir(targetsDir, { recursive: true });
  await fs.writeFile(mtPath, mtContent);
  console.log(`  + ${path.relative(configDir, mtPath)}`);

  // Generate DoomsdayTargets.sol
  const ddContent = doomsdayTargetsTemplate({});
  const ddPath = path.join(targetsDir, 'DoomsdayTargets.sol');
  await fs.writeFile(ddPath, ddContent);
  console.log(`  + ${path.relative(configDir, ddPath)}`);

  // Generate CryticTester.sol
  const ctContent = cryticTesterTemplate({ cryticTesterName: 'CryticTester' });
  const ctPath = path.join(baseDir, 'CryticTester.sol');
  await fs.writeFile(ctPath, ctContent);
  console.log(`  + ${path.relative(configDir, ctPath)}`);

  // Generate CryticToFoundry.sol
  const cfContent = cryticToFoundryTemplate({ cryticToFoundryName: 'CryticToFoundry' });
  const cfPath = path.join(baseDir, 'CryticToFoundry.sol');
  await fs.writeFile(cfPath, cfContent);
  console.log(`  + ${path.relative(configDir, cfPath)}`);

  // Generate echidna.yaml and medusa.json at project root
  const echidnaContent = echidnaConfigTemplate({ corpusDir: 'echidna' });
  const echidnaPath = path.join(configDir, 'echidna.yaml');
  await fs.writeFile(echidnaPath, echidnaContent);
  console.log(`  + echidna.yaml`);

  const medusaContent = medusaConfigTemplate({ cryticTesterName: 'CryticTester' });
  const medusaPath = path.join(configDir, 'medusa.json');
  await fs.writeFile(medusaPath, medusaContent);
  console.log(`  + medusa.json`);

  // Generate SelectorStorage.sol with constants for all target functions
  const ssContent = allFunctionParams.length > 0
    ? selectorStorageTemplate({ functions: allFunctionParams })
    : `// SPDX-License-Identifier: GPL-2.0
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
  console.log(`  + ${path.relative(configDir, ssPath)}`);

  console.log('\n-- Scaffold complete --');
  if (mockResults.length > 0) {
    console.log(`Generated ${mockResults.length} mock(s): ${mockResults.map(m => m.mockName).join(', ')}`);
  }
  console.log('1. Fill in any remaining TODO(LLM) markers');
  console.log('2. Run `forge build` to check compilation');
  console.log('3. Add target function handlers and properties');
}
