import * as fs from 'fs/promises';
import * as path from 'path';
import * as $ from 'solc-typed-ast';
import { CallType, RecordItem } from './types';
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

const signatureFromFnDef = (fnDef: $.FunctionDefinition): string => {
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
  includeDeps: boolean = false
): RecordItem[] => {
  const result: RecordItem[] = [];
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
        const refSourceUnit = n.vReferencedDeclaration.getClosestParentByType($.SourceUnit);
        if (result.some((x) => x.ast === n.vReferencedDeclaration)) {
          return;
        }
        result.push({
          ast: n.vReferencedDeclaration,
          children: processFunction(n.vReferencedDeclaration, includeDeps),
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
  const result: Record<string, any> = {};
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
    if (!result['vFunctions'].some((x: $.FunctionDefinition) => signatureEquals(x, fnDef))) {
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


export async function buildCoverageMap(
  asts: $.SourceUnit[],
  foundryRoot: string,
  contractFunctions: Map<string, Set<string>>
): Promise<Record<string, string[]>> {
  const coverage = new Map<string, Set<string>>();
  const fileCache = new Map<string, string>();
  let nodesVisited = 0;
  let nodesAdded = 0;

  const shouldSkipPath = (relPath: string): boolean => {
    return skipPatterns.some((p) => relPath.includes(p));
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
      const recs = (processed['vFunctions'] || []) as RecordItem[];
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
    if (shouldSkipPath(relPath)) {
      continue; // skip test/script/lib files at the final emission step only
    }
    const sorted = Array.from(ranges).sort((a, b) => {
      const start = (val: string) => parseInt(val.split('-')[0], 10);
      return start(a) - start(b);
    });
    normalized[relPath] = sorted;
  }

  return normalized;
}