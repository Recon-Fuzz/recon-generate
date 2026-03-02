import * as fs from 'fs/promises';
import * as path from 'path';
import parser from '@solidity-parser/parser';
import { camel, snake } from 'case';

// ── Types ──

interface ParsedParam {
  name: string;
  type: string; // Solidity type string (e.g. "uint256", "address", "bytes32")
  isStruct: boolean;
}

interface ParsedFunction {
  name: string;
  inputs: ParsedParam[];
  outputs: ParsedParam[];
  stateMutability: string; // "view" | "pure" | "nonpayable" | "payable"
}

interface ParsedInterface {
  name: string;
  functions: ParsedFunction[];
  filePath: string;
}

export interface MockContract {
  interfaceName: string;
  mockName: string;
  camelName: string;
  snakeName: string;
  functions: ParsedFunction[];
  filePath: string; // interface source path for import
  /** Functions with outputs — these get storage vars, setters, and constructor params */
  viewFunctions: ParsedFunction[];
  /** Functions without outputs — these get empty implementations */
  nonViewFunctions: ParsedFunction[];
}

// ── Parser ──

/**
 * Resolve a type node from @solidity-parser/parser to a Solidity type string.
 */
function resolveTypeName(node: any): string {
  if (!node) return 'uint256';

  switch (node.type) {
    case 'ElementaryTypeName':
      return node.name; // "uint256", "address", "bool", etc.
    case 'UserDefinedTypeName':
      return node.namePath; // "IFoo.SomeStruct"
    case 'ArrayTypeName': {
      const base = resolveTypeName(node.baseTypeName);
      if (node.length) {
        return `${base}[${node.length.number || node.length}]`;
      }
      return `${base}[]`;
    }
    case 'Mapping':
      return `mapping(${resolveTypeName(node.keyType)} => ${resolveTypeName(node.valueType)})`;
    default:
      return 'uint256';
  }
}

function needsMemory(type: string): boolean {
  return type === 'string' || type === 'bytes' || type.includes('[]') || type.includes('mapping');
}

/**
 * Parse an interface .sol file and extract function signatures.
 */
export async function parseInterface(filePath: string): Promise<ParsedInterface> {
  const content = await fs.readFile(filePath, 'utf-8');

  let ast: any;
  try {
    ast = parser.parse(content, { tolerant: true });
  } catch (e) {
    throw new Error(`Failed to parse interface at ${filePath}: ${e}`);
  }

  // Find the interface definition
  let interfaceDef: any = null;
  for (const node of ast.children || []) {
    if (node.type === 'ContractDefinition' && node.kind === 'interface') {
      interfaceDef = node;
      break;
    }
  }

  if (!interfaceDef) {
    // Try abstract contract as fallback
    for (const node of ast.children || []) {
      if (node.type === 'ContractDefinition') {
        interfaceDef = node;
        break;
      }
    }
  }

  if (!interfaceDef) {
    throw new Error(`No interface found in ${filePath}`);
  }

  const functions: ParsedFunction[] = [];

  for (const member of interfaceDef.subNodes || []) {
    if (member.type !== 'FunctionDefinition') continue;
    if (member.isConstructor || member.isReceiveEther || member.isFallback) continue;

    const inputs: ParsedParam[] = (member.parameters || []).map((p: any) => ({
      name: p.name || `arg${(member.parameters || []).indexOf(p)}`,
      type: resolveTypeName(p.typeName),
      isStruct: p.typeName?.type === 'UserDefinedTypeName',
    }));

    const outputs: ParsedParam[] = (member.returnParameters || []).map((p: any, i: number) => ({
      name: p.name || `value${i}`,
      type: resolveTypeName(p.typeName),
      isStruct: p.typeName?.type === 'UserDefinedTypeName',
    }));

    functions.push({
      name: member.name,
      inputs,
      outputs,
      stateMutability: member.stateMutability || 'nonpayable',
    });
  }

  return {
    name: interfaceDef.name,
    functions,
    filePath,
  };
}

// ── Mock Solidity generation ──

/**
 * Build a MockContract context from a parsed interface.
 */
export function buildMockContext(parsed: ParsedInterface, mockName: string): MockContract {
  const viewFunctions = parsed.functions.filter(f => f.outputs.length > 0);
  const nonViewFunctions = parsed.functions.filter(f => f.outputs.length === 0);

  return {
    interfaceName: parsed.name,
    mockName,
    camelName: camel(mockName),
    snakeName: snake(mockName),
    functions: parsed.functions,
    filePath: parsed.filePath,
    viewFunctions,
    nonViewFunctions,
  };
}

/**
 * Generate storage variable name for a function's return value.
 */
function storageVarName(funcName: string, outputIndex: number, totalOutputs: number): string {
  if (totalOutputs === 1) return `_${funcName}Return`;
  return `_${funcName}Return_${outputIndex}`;
}

/**
 * Render the Solidity type with memory qualifier if needed for a parameter declaration.
 */
function typeWithMemory(type: string): string {
  return needsMemory(type) ? `${type} memory` : type;
}

/**
 * Generate the complete mock Solidity contract.
 */
export function generateMockSolidity(mock: MockContract, interfaceImportPath: string): string {
  const lines: string[] = [];

  lines.push('// SPDX-License-Identifier: GPL-2.0');
  lines.push('pragma solidity ^0.8.0;');
  lines.push('');
  lines.push(`import {${mock.interfaceName}} from "${interfaceImportPath}";`);
  lines.push('');
  lines.push(`contract ${mock.mockName} is ${mock.interfaceName} {`);

  // Storage variables for return values
  if (mock.viewFunctions.length > 0) {
    lines.push('');
    lines.push('    // === Return value storage === //');
    for (const func of mock.viewFunctions) {
      for (let i = 0; i < func.outputs.length; i++) {
        const out = func.outputs[i];
        const varName = storageVarName(func.name, i, func.outputs.length);
        lines.push(`    ${out.type} internal ${varName};`);
      }
    }
  }

  // Constructor — takes initial values for all return-value storage vars
  const ctorParams: string[] = [];
  const ctorAssignments: string[] = [];
  for (const func of mock.viewFunctions) {
    for (let i = 0; i < func.outputs.length; i++) {
      const out = func.outputs[i];
      const varName = storageVarName(func.name, i, func.outputs.length);
      const paramName = `${varName}_`;
      ctorParams.push(`${typeWithMemory(out.type)} ${paramName}`);
      ctorAssignments.push(`        ${varName} = ${paramName};`);
    }
  }

  lines.push('');
  if (ctorParams.length > 0) {
    lines.push(`    constructor(`);
    for (let i = 0; i < ctorParams.length; i++) {
      const comma = i < ctorParams.length - 1 ? ',' : '';
      lines.push(`        ${ctorParams[i]}${comma}`);
    }
    lines.push('    ) {');
    lines.push(...ctorAssignments);
    lines.push('    }');
  }

  // View functions — return stored values
  if (mock.viewFunctions.length > 0) {
    lines.push('');
    lines.push('    // === View / pure functions — return stored values === //');
    for (const func of mock.viewFunctions) {
      const inputParams = func.inputs.map(p => `${typeWithMemory(p.type)} ${p.name}`).join(', ');
      const outputTypes = func.outputs.map(o => `${typeWithMemory(o.type)}`).join(', ');

      lines.push('');
      lines.push(`    function ${func.name}(${inputParams}) external view returns (${outputTypes}) {`);
      if (func.outputs.length === 1) {
        lines.push(`        return ${storageVarName(func.name, 0, 1)};`);
      } else {
        const retVars = func.outputs.map((_, i) => storageVarName(func.name, i, func.outputs.length)).join(', ');
        lines.push(`        return (${retVars});`);
      }
      lines.push('    }');
    }
  }

  // Setter functions — one per view function
  if (mock.viewFunctions.length > 0) {
    lines.push('');
    lines.push('    // === Setter functions — called by target function handlers === //');
    for (const func of mock.viewFunctions) {
      const setterParams = func.outputs.map((o, i) => {
        const varName = storageVarName(func.name, i, func.outputs.length);
        return `${typeWithMemory(o.type)} ${varName}_`;
      }).join(', ');

      const funcNameCapitalized = func.name.charAt(0).toUpperCase() + func.name.slice(1);

      lines.push('');
      lines.push(`    function set${funcNameCapitalized}(${setterParams}) external {`);
      for (let i = 0; i < func.outputs.length; i++) {
        const varName = storageVarName(func.name, i, func.outputs.length);
        lines.push(`        ${varName} = ${varName}_;`);
      }
      lines.push('    }');
    }
  }

  // Non-view functions — empty implementations
  if (mock.nonViewFunctions.length > 0) {
    lines.push('');
    lines.push('    // === Non-view functions — empty implementations === //');
    for (const func of mock.nonViewFunctions) {
      const inputParams = func.inputs.map(p => `${typeWithMemory(p.type)} ${p.name}`).join(', ');
      const payable = func.stateMutability === 'payable' ? ' payable' : '';
      lines.push('');
      lines.push(`    function ${func.name}(${inputParams}) external${payable} {`);
      lines.push('        // no-op');
      lines.push('    }');
    }
  }

  lines.push('}');
  lines.push('');

  return lines.join('\n');
}

/**
 * Generate mock target functions Solidity contract.
 */
export function generateMockTargets(mock: MockContract): string {
  const lines: string[] = [];

  lines.push('// SPDX-License-Identifier: GPL-2.0');
  lines.push('pragma solidity ^0.8.0;');
  lines.push('');
  lines.push('import {BaseTargetFunctions} from "@chimera/BaseTargetFunctions.sol";');
  lines.push('import {Properties} from "../Properties.sol";');
  lines.push(`import {${mock.mockName}} from "../mocks/${mock.mockName}.sol";`);
  lines.push('');
  lines.push(`/// @dev Target functions for ${mock.mockName} — lets the fuzzer control mock return values`);
  lines.push(`/// @notice Generated by recon-generate managers`);
  lines.push(`abstract contract ${mock.mockName}Targets is`);
  lines.push('    BaseTargetFunctions,');
  lines.push('    Properties');
  lines.push('{');

  for (const func of mock.viewFunctions) {
    const funcNameCapitalized = func.name.charAt(0).toUpperCase() + func.name.slice(1);
    const setterParams = func.outputs.map((o, i) => {
      const varName = storageVarName(func.name, i, func.outputs.length);
      return `${typeWithMemory(o.type)} ${varName}_`;
    }).join(', ');
    const callArgs = func.outputs.map((_, i) => {
      return `${storageVarName(func.name, i, func.outputs.length)}_`;
    }).join(', ');

    lines.push('');
    lines.push(`    /// @dev Set return values for ${mock.interfaceName}.${func.name}()`);
    lines.push(`    function ${mock.snakeName}_set_${snake(func.name)}(${setterParams}) public {`);
    lines.push(`        ${mock.mockName}(${mock.camelName}).set${funcNameCapitalized}(${callArgs});`);
    lines.push('    }');
  }

  lines.push('}');
  lines.push('');

  return lines.join('\n');
}

// ── Orchestrator (used by managers.ts scaffold) ──

export interface MockGenerationResult {
  mockName: string;
  camelName: string;
  snakeName: string;
  mockSolidity: string;
  targetsSolidity: string;
  /** Constructor param names and types for Setup.sol */
  ctorParams: Array<{ name: string; type: string }>;
  interfaceImportPath: string;
}

/**
 * Generate a mock contract + targets from an interface file path.
 */
export async function generateMockFromInterface(
  interfacePath: string,
  mockName: string,
  foundryRoot: string,
): Promise<MockGenerationResult> {
  const resolvedPath = path.isAbsolute(interfacePath)
    ? interfacePath
    : path.resolve(foundryRoot, interfacePath);

  const parsed = await parseInterface(resolvedPath);
  const mock = buildMockContext(parsed, mockName);

  // Import path relative to foundry root (how Solidity imports work)
  const interfaceImportPath = interfacePath;

  const mockSolidity = generateMockSolidity(mock, interfaceImportPath);
  const targetsSolidity = generateMockTargets(mock);

  // Build constructor params list for Setup.sol
  const ctorParams: Array<{ name: string; type: string }> = [];
  for (const func of mock.viewFunctions) {
    for (let i = 0; i < func.outputs.length; i++) {
      const out = func.outputs[i];
      const varName = storageVarName(func.name, i, func.outputs.length);
      ctorParams.push({ name: `${varName}_`, type: out.type });
    }
  }

  return {
    mockName,
    camelName: mock.camelName,
    snakeName: mock.snakeName,
    mockSolidity,
    targetsSolidity,
    ctorParams,
    interfaceImportPath,
  };
}
