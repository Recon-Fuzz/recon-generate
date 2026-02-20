import parser from '@solidity-parser/parser';
import { HardcodedAddressInfo } from '../types';

const ADDRESS_REGEX = /^0x[a-fA-F0-9]{40}$/;

/**
 * Optional callback to resolve source code for imported parent contracts.
 * Given a contract name, returns the Solidity source containing it, or null.
 */
export type SourceResolver = (contractName: string) => string | null;

/**
 * Scan Solidity source for hardcoded mainnet addresses in state variable
 * initializers and detect when the constructor (directly or transitively)
 * calls methods on those variables.
 *
 * Inheritance-aware: also scans parent contracts for hardcoded addresses and
 * inherited functions. Parent constructors are checked too (they run during
 * child deployment).
 *
 * @param source       The Solidity source text
 * @param contractName The specific contract to analyze
 * @param resolveSource Optional callback to resolve source for imported parent contracts
 */
export function scanHardcodedAddresses(
  source: string,
  contractName: string,
  resolveSource?: SourceResolver,
): HardcodedAddressInfo[] {
  let ast: any;
  try {
    ast = parser.parse(source, { tolerant: true, loc: true });
  } catch {
    return [];
  }

  // Build a map of all contracts in this file
  const contractMap = buildContractMap(ast);

  const contractNode = contractMap.get(contractName);
  if (!contractNode) return [];

  // Collect hardcoded vars, functions, and constructor info from the full
  // inheritance chain (target + all ancestors)
  const mergedVars = new Map<string, { address: string; line: number; fromContract: string }>();
  const mergedFunctions = new Map<string, any>();
  const allConstructors: { body: any; modifiers: string[]; fromContract: string }[] = [];

  // Walk the inheritance chain (depth-first, matching Solidity C3 linearization order)
  const visitedContracts = new Set<string>();
  collectInheritanceChain(
    contractName,
    contractMap,
    resolveSource,
    visitedContracts,
    mergedVars,
    mergedFunctions,
    allConstructors,
  );

  if (mergedVars.size === 0) return [];

  // Walk ALL constructors in the chain (all run during deployment)
  const calledOnVars = new Set<string>();
  for (const ctor of allConstructors) {
    if (!ctor.body) continue;
    const visited = new Set<string>();
    walkBodyForCalls(ctor.body, mergedVars, mergedFunctions, calledOnVars, visited);

    // Also walk functions called via constructor modifiers
    for (const modName of ctor.modifiers) {
      if (mergedFunctions.has(modName) && !visited.has(modName)) {
        visited.add(modName);
        walkBodyForCalls(mergedFunctions.get(modName), mergedVars, mergedFunctions, calledOnVars, visited);
      }
    }
  }

  // Build results — attribute each var to the target contract (even if inherited)
  const results: HardcodedAddressInfo[] = [];
  for (const [varName, info] of mergedVars) {
    results.push({
      contractName,
      variableName: varName,
      address: info.address,
      calledInConstructor: calledOnVars.has(varName),
      lineNumber: info.line,
    });
  }

  return results;
}

/**
 * Build a map of contract name → AST node for all contracts in a parsed file.
 */
function buildContractMap(ast: any): Map<string, any> {
  const map = new Map<string, any>();
  for (const node of ast.children ?? []) {
    if (node.type === 'ContractDefinition' && node.name) {
      map.set(node.name, node);
    }
  }
  return map;
}

/**
 * Recursively collect hardcoded vars, functions, and constructors from a contract
 * and all its ancestors.
 */
function collectInheritanceChain(
  contractName: string,
  localContractMap: Map<string, any>,
  resolveSource: SourceResolver | undefined,
  visitedContracts: Set<string>,
  mergedVars: Map<string, { address: string; line: number; fromContract: string }>,
  mergedFunctions: Map<string, any>,
  allConstructors: { body: any; modifiers: string[]; fromContract: string }[],
): void {
  if (visitedContracts.has(contractName)) return;
  visitedContracts.add(contractName);

  // Try to find the contract AST node — first locally, then via resolver
  let contractNode = localContractMap.get(contractName);
  let resolvedContractMap: Map<string, any> | null = null;

  if (!contractNode && resolveSource) {
    const parentSource = resolveSource(contractName);
    if (parentSource) {
      try {
        const parentAst = parser.parse(parentSource, { tolerant: true, loc: true });
        resolvedContractMap = buildContractMap(parentAst);
        contractNode = resolvedContractMap.get(contractName);
      } catch {
        // Can't parse parent source — skip
      }
    }
  }

  if (!contractNode) return;

  // Recurse into base contracts first (parents before child — matches constructor order)
  const baseContracts = (contractNode.baseContracts ?? [])
    .map((b: any) => b.baseName?.namePath)
    .filter(Boolean) as string[];

  for (const baseName of baseContracts) {
    // Use the resolved contract map if the parent was found via resolver, else fall back to local
    const mapForBase = resolvedContractMap ?? localContractMap;
    collectInheritanceChain(
      baseName,
      mapForBase,
      resolveSource,
      visitedContracts,
      mergedVars,
      mergedFunctions,
      allConstructors,
    );
  }

  // Collect hardcoded state variables from this contract
  for (const sub of contractNode.subNodes ?? []) {
    if (sub.type !== 'StateVariableDeclaration') continue;
    const initValue = sub.initialValue;
    if (!initValue) continue;

    for (const varDecl of sub.variables ?? []) {
      const varName = varDecl.name;
      if (!varName) continue;

      const addresses = collectHexAddresses(initValue);
      if (addresses.length > 0) {
        const line = varDecl.loc?.start?.line ?? sub.loc?.start?.line ?? 0;
        // Don't overwrite — child's redefinition takes priority (already in map)
        if (!mergedVars.has(varName)) {
          mergedVars.set(varName, { address: addresses[0], line, fromContract: contractName });
        }
      }
    }
  }

  // Collect functions and constructor from this contract
  for (const sub of contractNode.subNodes ?? []) {
    if (sub.type !== 'FunctionDefinition') continue;
    if (sub.isConstructor) {
      const modifiers: string[] = [];
      for (const mod of sub.modifiers ?? []) {
        if (mod.name) modifiers.push(mod.name);
      }
      allConstructors.push({ body: sub.body, modifiers, fromContract: contractName });
    } else if (sub.name) {
      // Child overrides parent — child function takes priority
      // Since we process parents first, child will overwrite
      mergedFunctions.set(sub.name, sub.body);
    }
  }
}

/**
 * Recursively collect hex addresses from an expression tree.
 * Handles patterns like:
 *   - `0xdBdb4d16...` (NumberLiteral/HexNumber)
 *   - `IERC20(0xdBdb4d16...)` (FunctionCall wrapping a hex)
 *   - `address(0xdBdb4d16...)` (type conversion)
 */
function collectHexAddresses(node: any): string[] {
  if (!node || typeof node !== 'object') return [];

  const addresses: string[] = [];

  if (node.type === 'NumberLiteral' && ADDRESS_REGEX.test(node.number)) {
    addresses.push(node.number);
  }
  if (node.type === 'HexNumber' && ADDRESS_REGEX.test(node.value)) {
    addresses.push(node.value);
  }

  // Recurse into known child expression fields
  for (const key of ['expression', 'arguments', 'components', 'left', 'right', 'subExpression']) {
    const child = node[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        addresses.push(...collectHexAddresses(item));
      }
    } else if (child && typeof child === 'object') {
      addresses.push(...collectHexAddresses(child));
    }
  }

  return addresses;
}

/**
 * Walk a function body to find:
 * 1. MemberAccess calls on hardcoded state variables (e.g. alcx.approve(...))
 * 2. Internal function calls (e.g. reApprove()) — recurse into those
 */
function walkBodyForCalls(
  body: any,
  hardcodedVars: Map<string, { address: string; line: number; fromContract?: string }>,
  functions: Map<string, any>,
  calledOnVars: Set<string>,
  visited: Set<string>,
): void {
  if (!body) return;

  const walk = (node: any) => {
    if (!node || typeof node !== 'object') return;

    if (node.type === 'FunctionCall') {
      const expr = node.expression;

      // Pattern: stateVar.method(...)  →  MemberAccess on Identifier
      if (expr?.type === 'MemberAccess' && expr.expression?.type === 'Identifier') {
        const varName = expr.expression.name;
        if (hardcodedVars.has(varName)) {
          calledOnVars.add(varName);
        }
      }

      // Pattern: internalFunction()  →  direct Identifier call
      if (expr?.type === 'Identifier') {
        const fnName = expr.name;
        if (functions.has(fnName) && !visited.has(fnName)) {
          visited.add(fnName);
          walkBodyForCalls(functions.get(fnName), hardcodedVars, functions, calledOnVars, visited);
        }
      }
    }

    // Recurse into all child nodes
    for (const key of Object.keys(node)) {
      if (key === 'type' || key === 'loc' || key === 'range' || key === 'comments') continue;
      const child = node[key];
      if (Array.isArray(child)) {
        for (const item of child) {
          if (item && typeof item === 'object' && item.type) walk(item);
        }
      } else if (child && typeof child === 'object' && child.type) {
        walk(child);
      }
    }
  };

  walk(body);
}
