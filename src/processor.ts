import * as fs from 'fs/promises';
import * as path from 'path';
import * as $ from 'solc-typed-ast';
import {
  Abi,
  Actor,
  CallType,
  ContractMetadata,
  FunctionDefinitionParams,
  Mode,
  ReconConfigContract,
  ReconConfigFunction,
  RecordItem,
} from './types';
import {
  getCallType,
  getDefinitions,
  getLines,
  signatureEquals,
} from './utils';

const stripDataLocation = (raw: string): string => {
  if (!raw) {
    return '';
  }
  const noLocation = raw
    .replace(/\s+(storage|memory|calldata)(\s+pointer)?/g, '')
    .replace(/\s+pointer/g, '');
  const noPrefix = noLocation
    .replace(/^struct\s+/, '')
    .replace(/^enum\s+/, '')
    .replace(/^contract\s+/, '')
    .trim();
  return noPrefix;
};

const simplifyParamType = (t: string): string => {
  const arraySuffixMatch = t.match(/(\[.*\])$/);
  const arraySuffix = arraySuffixMatch ? arraySuffixMatch[1] : '';
  const base = arraySuffix ? t.slice(0, -arraySuffix.length) : t;
  const segments = base.split('.');
  const simple = segments[segments.length - 1];
  return `${simple}${arraySuffix}`;
};

const simplifySignature = (sig: string): string => {
  const match = sig.match(/^(.*?)\((.*)\)$/);
  if (!match) return sig;
  const name = match[1];
  const params = match[2];
  if (!params) return `${name}()`;
  const simplifiedParams = params
    .split(',')
    .map((p) => simplifyParamType(p.trim()))
    .join(',');
  return `${name}(${simplifiedParams})`;
};

export const signatureFromFnDef = (fnDef: $.FunctionDefinition): string => {
  const params = fnDef.vParameters.vParameters
    .map((p) => stripDataLocation(p.typeString ?? ''))
    .join(',');
  const name = fnDef.name
    || (fnDef.kind === $.FunctionKind.Constructor
      ? 'constructor'
      : fnDef.kind === $.FunctionKind.Fallback
        ? 'fallback'
        : fnDef.kind === $.FunctionKind.Receive
          ? 'receive'
          : '');
  return `${name}(${params})`;
};

const matchesSignature = (sig: string, allowed: Set<string>): boolean => {
  if (allowed.has(sig)) return true;

  const nameOnly = sig.split('(')[0];
  if (allowed.has(nameOnly)) return true;

  const simplifiedSig = simplifySignature(sig);
  const simplifiedName = simplifiedSig.split('(')[0];
  if (allowed.has(simplifiedSig) || allowed.has(simplifiedName)) return true;

  const simplifiedAllowed = new Set(Array.from(allowed).map((s) => simplifySignature(s)));
  if (simplifiedAllowed.has(sig) || simplifiedAllowed.has(nameOnly)) return true;
  if (simplifiedAllowed.has(simplifiedSig) || simplifiedAllowed.has(simplifiedName)) return true;

  return false;
};

const processFunction = (
  fnDef: $.FunctionDefinition | $.ModifierDefinition,
  includeDeps: boolean = false,
  visited: Set<number> = new Set(),
): RecordItem[] => {
  const result: RecordItem[] = [];
  if (visited.has(fnDef.id)) {
    return result;
  }
  visited.add(fnDef.id);

  fnDef.walk((n) => {
    if (
      'vReferencedDeclaration' in n &&
      n.vReferencedDeclaration &&
      n.vReferencedDeclaration !== fnDef
    ) {
      if (
        n.vReferencedDeclaration instanceof $.FunctionDefinition ||
        n.vReferencedDeclaration instanceof $.ModifierDefinition
      ) {
        if (visited.has(n.vReferencedDeclaration.id)) {
          return; // break potential recursion cycles
        }
        if (result.some((x) => x.ast === n.vReferencedDeclaration)) {
          return;
        }
        const nextVisited = new Set(visited);
        result.push({
          ast: n.vReferencedDeclaration,
          children: processFunction(n.vReferencedDeclaration, includeDeps, nextVisited),
          callType: n instanceof $.FunctionCall ? getCallType(n) : CallType.Internal,
        });
      }
    }
  });
  return result;
};

export const processContract = (
  contract: $.ContractDefinition
) => {
  const result: Record<string, RecordItem[]> = {};
  result['vFunctions'] = [];
  const allFunctions = getDefinitions(
    contract,
    'vFunctions',
    true
  ).reverse() as $.FunctionDefinition[];

  for (const fnDef of allFunctions.filter((x) => x.implemented)) {
    if (
      fnDef.visibility !== $.FunctionVisibility.External &&
      fnDef.visibility !== $.FunctionVisibility.Public
    ) {
      continue;
    }
    if (
      (fnDef.stateMutability === $.FunctionStateMutability.Pure ||
        fnDef.stateMutability === $.FunctionStateMutability.View)
    ) {
      continue;
    }
    if (!result['vFunctions'].some((x) => signatureEquals(x.ast as $.FunctionDefinition, fnDef))) {
      const rec: RecordItem = {
        ast: fnDef,
        children: processFunction(fnDef),
      };
      result['vFunctions'].push(rec);
    }
  }
  return result;
};

const skipPatterns = [
    'test/',
    'tests/',
    'script/',
    'scripts/',
    'contracts/test/',
    'contracts/script/',
    'contracts/scripts/',
    'lib/forge-std/',
    'lib/chimera/',
    'lib/setup-helpers/',
];

/**
 * Normalizes a path by stripping common prefixes like /recon/ that some servers add.
 * This ensures consistent path handling across different environments.
 */
const normalizePath = (relPath: string): string => {
  // Strip leading /recon/ or recon/ prefix if present
  let normalized = relPath.replace(/^\/?(recon)\//i, '');
  // Ensure no leading slash for relative paths
  normalized = normalized.replace(/^\/+/, '');
  return normalized;
};

/**
 * Checks if a line should be excluded from coverage.
 * Lines that Echidna cannot report on:
 * - Empty lines or whitespace-only lines
 * - Comment-only lines (// ...) but NOT lines with code before comment
 * - Lines with only "}"
 * - Lines with only "});"
 * - Lines with only "} else {"
 */
const isUncoverableLine = (line: string): boolean => {
  const trimmed = line.trim();
  
  // Empty or whitespace-only
  if (trimmed === '') return true;
  
  // Comment-only line (starts with //)
  if (/^\/\//.test(trimmed)) return true;
  
  // Block comment only line
  if (/^\/\*.*\*\/$/.test(trimmed)) return true;
  if (/^\*/.test(trimmed)) return true; // middle of block comment
  if (/^\/\*/.test(trimmed) && !/\*\//.test(trimmed)) return true; // start of multi-line block comment
  
  // Lines with only closing braces/brackets
  if (trimmed === '}') return true;
  if (trimmed === '});') return true;
  if (trimmed === ')') return true;
  if (trimmed === ');') return true;
  if (trimmed === '_;') return true;
  if (trimmed === '} else {') return true;
  if (trimmed === '} else if') return true;
  if (/^\}\s*else\s*\{$/.test(trimmed)) return true;
  if (/^\}\s*else\s+if\s*\(/.test(trimmed)) return true;
  
  // Unchecked blocks
  if (trimmed === 'unchecked {') return true;
  if (/^unchecked\s*\{$/.test(trimmed)) return true;
  
  return false;
};

/**
 * Filters a range of lines, removing uncoverable lines and splitting into valid sub-ranges.
 * @param lines Array of all lines in the file (0-indexed)
 * @param startLine 1-based start line
 * @param endLine 1-based end line
 * @returns Array of range strings (e.g., ["5", "7-9", "12"])
 */
const filterLineRange = (
  lines: string[],
  startLine: number,
  endLine: number
): string[] => {
  const result: string[] = [];
  let rangeStart: number | null = null;

  for (let lineNum = startLine; lineNum <= endLine; lineNum++) {
    const lineIndex = lineNum - 1; // Convert to 0-based index
    const line = lines[lineIndex] ?? '';
    
    if (isUncoverableLine(line)) {
      // End current range if we have one
      if (rangeStart !== null) {
        const rangeEnd = lineNum - 1;
        result.push(rangeStart === rangeEnd ? `${rangeStart}` : `${rangeStart}-${rangeEnd}`);
        rangeStart = null;
      }
    } else {
      // Start new range or continue existing one
      if (rangeStart === null) {
        rangeStart = lineNum;
      }
    }
  }

  // Close any remaining range
  if (rangeStart !== null) {
    result.push(rangeStart === endLine ? `${rangeStart}` : `${rangeStart}-${endLine}`);
  }

  return result;
};

export async function buildCoverageMap(
  asts: $.SourceUnit[],
  foundryRoot: string,
  contractFunctions: Map<string, Set<string>>
): Promise<Record<string, string[]>> {
  const coverage = new Map<string, Set<string>>();
  const fileCache = new Map<string, string>();
  const fileLinesCache = new Map<string, string[]>();
  let nodesVisited = 0;
  let nodesAdded = 0;

  const shouldSkipPath = (relPath: string): boolean => {
    return skipPatterns.some((p) => relPath.includes(p));
  };

  const getFileLines = async (absPath: string): Promise<string[]> => {
    let lines = fileLinesCache.get(absPath);
    if (!lines) {
      let content = fileCache.get(absPath);
      if (!content) {
        try {
          content = await fs.readFile(absPath, 'utf8');
          fileCache.set(absPath, content);
        } catch {
          return [];
        }
      }
      lines = content.split('\n');
      fileLinesCache.set(absPath, lines);
    }
    return lines;
  };

  const addNodeRange = async (node: $.ASTNode) => {
    nodesVisited++;
    const srcUnit = node.getClosestParentByType($.SourceUnit);
    if (!srcUnit) {
      return;
    }

    const parentContract = node.getClosestParentByType($.ContractDefinition);
    if (parentContract && parentContract.kind === 'interface') {
      return;
    }

    const absPath = path.isAbsolute(srcUnit.absolutePath)
      ? srcUnit.absolutePath
      : path.join(foundryRoot, srcUnit.absolutePath);

    let content = fileCache.get(absPath);
    if (!content) {
      try {
        content = await fs.readFile(absPath, 'utf8');
        fileCache.set(absPath, content);
      } catch {
        return;
      }
    }

    const src = (node as any).src as string | undefined;
    if (!src) {
      return;
    }

    const { start, end } = getLines(content, src);
    const key = path.relative(foundryRoot, absPath);
    const entry = coverage.get(key) ?? new Set<string>();
    entry.add(start === end ? `${start}` : `${start}-${end}`);
    coverage.set(key, entry);
    nodesAdded++;
  };

  const walkRecord = async (rec: RecordItem) => {
    await addNodeRange(rec.ast);
    for (const child of rec.children) {
      await walkRecord(child);
    }
  };

  for (const ast of asts) {
    for (const contract of ast.getChildrenByType($.ContractDefinition)) {
      if (contract.kind === 'interface') {
        continue;
      }

      const allowedFns = contractFunctions.get(contract.name);
      if (!allowedFns || allowedFns.size === 0) {
        continue;
      }

      const processed = processContract(contract);
      const recs = processed['vFunctions'] || [];
      if (recs.length === 0) {
        continue;
      }
      for (const rec of recs) {
        const sig = signatureFromFnDef(rec.ast as $.FunctionDefinition);
        if (!matchesSignature(sig, allowedFns)) {
          continue;
        }
        await walkRecord(rec);
      }
    }
  }

  const normalized: Record<string, string[]> = {};
  for (const [relPath, ranges] of coverage.entries()) {
    // Normalize the path to handle /recon/ prefix
    const normalizedRelPath = normalizePath(relPath);
    
    if (shouldSkipPath(normalizedRelPath)) {
      continue; // skip test/script/lib files at the final emission step only
    }

    const absPath = path.isAbsolute(relPath)
      ? relPath
      : path.join(foundryRoot, relPath);
    const lines = await getFileLines(absPath);

    // Expand all ranges, filter uncoverable lines, and collect valid line numbers
    const validLines = new Set<number>();
    for (const range of ranges) {
      const parts = range.split('-');
      const start = parseInt(parts[0], 10);
      const end = parts.length > 1 ? parseInt(parts[1], 10) : start;
      
      for (let lineNum = start; lineNum <= end; lineNum++) {
        const lineIndex = lineNum - 1;
        const line = lines[lineIndex] ?? '';
        if (!isUncoverableLine(line)) {
          validLines.add(lineNum);
        }
      }
    }

    // Convert valid line numbers back to ranges
    const sortedLines = Array.from(validLines).sort((a, b) => a - b);
    const filteredRanges: string[] = [];
    let rangeStart: number | null = null;
    let rangeEnd: number | null = null;

    for (const lineNum of sortedLines) {
      if (rangeStart === null) {
        rangeStart = lineNum;
        rangeEnd = lineNum;
      } else if (lineNum === rangeEnd! + 1) {
        rangeEnd = lineNum;
      } else {
        // Emit previous range
        filteredRanges.push(rangeStart === rangeEnd ? `${rangeStart}` : `${rangeStart}-${rangeEnd}`);
        rangeStart = lineNum;
        rangeEnd = lineNum;
      }
    }

    // Emit final range
    if (rangeStart !== null) {
      filteredRanges.push(rangeStart === rangeEnd ? `${rangeStart}` : `${rangeStart}-${rangeEnd}`);
    }

    if (filteredRanges.length > 0) {
      // Use normalized path as key for consistent output
      normalized[normalizedRelPath] = filteredRanges;
    }
  }

  return normalized;
}


function computeSignature(item: Abi): string {
    const inputs = item.inputs.map(i =>
        i.internalType && i.internalType.startsWith('struct ')
            ? i.internalType.replace(/^struct\s+/, '')
            : i.type
    )
    return `${item.name ?? 'constructor'}(${inputs.join(',')})`;
}

function defaultFunctionsFromAbi(contract: ContractMetadata): ReconConfigFunction[] {
    const functions: ReconConfigFunction[] = [];
        for (const item of contract.abi) {
            if (['constructor', 'function'].includes(item.type) && !item.stateMutability?.match(/^(view|pure)$/)) {
                const sig = computeSignature(item);
                functions.push({ signature: sig, actor: Actor.ACTOR, mode: Mode.NORMAL });
            }
        }
    return functions;
}

export function collectFunctions(
    contracts: ContractMetadata[],
    reconConfig: Record<string, ReconConfigContract>
): {
    enabledContracts: ContractMetadata[];
    adminFunctions: FunctionDefinitionParams[];
    constructors: FunctionDefinitionParams[];
    otherFunctions: FunctionDefinitionParams[];
    nonSeparatedFunctions: FunctionDefinitionParams[];
    separatedByContract: Record<string, FunctionDefinitionParams[]>;
    allContractNames: string[];
} {
    const enabledContracts: ContractMetadata[] = [];
    const adminFunctions: FunctionDefinitionParams[] = [];
    const constructors: FunctionDefinitionParams[] = [];
    const otherFunctions: FunctionDefinitionParams[] = [];
    const nonSeparatedFunctions: FunctionDefinitionParams[] = [];
    const separatedByContract: Record<string, FunctionDefinitionParams[]> = {};

    for (const contract of contracts) {
        const cfg = reconConfig[contract.jsonPath] || { enabled: true, functions: [], separated: true };
        if (cfg.enabled === false) {
            continue;
        }
        enabledContracts.push(contract);

        const separated = cfg.separated !== false;
        const functionsConfig = Array.isArray(cfg.functions) ? cfg.functions : [];
        const functionList = functionsConfig.length > 0 ? functionsConfig : defaultFunctionsFromAbi(contract);

        for (const fnCfg of functionList) {
            const fnName = fnCfg.signature.split('(')[0];
            const fnAbi = contract.abi.find((item: any) => {
                if (item.type !== 'function' || item.name !== fnName) {
                    return false;
                }
                const sig = computeSignature(item);
                return sig === fnCfg.signature;
            });
            if (!fnAbi) {
                continue;
            }
            const fnInfo: FunctionDefinitionParams & { sig: string, ast?: $.ASTNode, code?: string } = {
                contractName: contract.name,
                contractPath: contract.path,
                functionName: fnAbi.name,
                abi: fnAbi,
                actor: fnCfg.actor || Actor.ACTOR,
                mode: fnCfg.mode || Mode.NORMAL,
                separated,
                sig: fnCfg.signature,
            };
            if (fnCfg.actor === Actor.ADMIN) {
                adminFunctions.push(fnInfo);
            } else {
                otherFunctions.push(fnInfo);
                if (separated) {
                    if (!separatedByContract[contract.name]) {
                        separatedByContract[contract.name] = [];
                    }
                    separatedByContract[contract.name].push(fnInfo);
                } else {
                    nonSeparatedFunctions.push(fnInfo);
                }
            }
        }

        const constructorAbi = contract.abi.find(item => item.type === 'constructor');
        if (constructorAbi) {
            const constructorInfo: FunctionDefinitionParams & { sig: string, ast?: $.ASTNode, code?: string } = {
                contractName: contract.name,
                contractPath: contract.path,
                functionName: 'constructor',
                abi: constructorAbi,
                actor: Actor.ACTOR,
                mode: Mode.NORMAL,
                separated: false,
                sig: computeSignature(constructorAbi),
            };
            constructors.push(constructorInfo);
        }
    }

    const allContractNames = [
        'Admin',
        'Doomsday',
        'Managers',
        ...Object.keys(separatedByContract)
    ].sort();

    return {
        enabledContracts,
        adminFunctions,
        constructors,
        otherFunctions,
        nonSeparatedFunctions,
        separatedByContract,
        allContractNames,
    };
}
