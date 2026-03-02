import * as fs from "fs/promises";
import * as path from "path";
import { camel } from "case";
import {
  ClampedFunctionDef,
  FunctionDefinitionParams,
  LinkingConfig,
  LinkingGroup,
  LinkingComposite,
  ParameterLabel,
  ParamDefinition,
} from "./types";

/**
 * Auto-detect and load a recon-linking.json config from the foundry root.
 * Tries suite-specific name first, then generic name.
 * Returns null if no config exists.
 */
export async function loadLinkingConfig(
  foundryRoot: string,
  suiteNameSnake: string,
  explicitPath?: string
): Promise<LinkingConfig | null> {
  const candidates: string[] = [];

  if (explicitPath) {
    candidates.push(explicitPath);
  } else {
    if (suiteNameSnake) {
      candidates.push(path.join(foundryRoot, `recon-${suiteNameSnake}-linking.json`));
    }
    candidates.push(path.join(foundryRoot, "recon-linking.json"));
  }

  for (const candidate of candidates) {
    try {
      const content = await fs.readFile(candidate, "utf8");
      const config = JSON.parse(content) as LinkingConfig;
      console.log(`[recon-generate] Loaded linking config from ${candidate}`);
      return config;
    } catch {
      // not found, try next
    }
  }

  return null;
}

/** Built-in pool groups that are always available in the harness. */
const BUILTIN_POOLS: LinkingGroup[] = [
  { name: "actor", type: "address", expr: "_getActor()", from: ["setup.actors"] },
  { name: "asset", type: "address", expr: "_getAsset()", from: ["setup.assets"] },
];

/** Resolve a source name to its expression and type from groups or composites. */
function resolveSource(
  sourceName: string,
  groups: LinkingGroup[],
  composites: LinkingComposite[]
): { expr: string; type: string } | null {
  const g = groups.find((x) => x.name === sourceName);
  if (g) return { expr: g.expr, type: g.type };
  const c = composites.find((x) => x.name === sourceName);
  if (c) return { expr: c.expr, type: c.type };
  // Fall back to built-in pools (actor, asset)
  const b = BUILTIN_POOLS.find((x) => x.name === sourceName);
  if (b) return { expr: b.expr, type: b.type };
  return null;
}

/** Compute the cartesian product of parameter labels. */
function cartesianProduct(
  paramLinks: Record<string, ParameterLabel[]>
): Record<string, ParameterLabel>[] {
  const keys = Object.keys(paramLinks);
  if (keys.length === 0) return [{}];

  let combos: Record<string, ParameterLabel>[] = [{}];
  for (const key of keys) {
    const labels = paramLinks[key];
    if (!labels || labels.length === 0) continue;
    const next: Record<string, ParameterLabel>[] = [];
    for (const combo of combos) {
      for (const label of labels) {
        next.push({ ...combo, [key]: label });
      }
    }
    combos = next;
  }
  return combos;
}

/**
 * Returns a safe instance name for generating the unclamped handler name.
 * Must match the logic in handlebars-helpers.ts functionDefinition helper.
 */
function handlerPrefix(contractName: string): string {
  return camel(contractName);
}

/**
 * Parse param types from a Solidity function signature string.
 * e.g. "deposit(uint256,address)" → ["uint256", "address"]
 * Handles nested tuples: "open((address,uint256),(uint256,uint256))" → ["(address,uint256)", "(uint256,uint256)"]
 */
function parseSignatureParamTypes(sig: string): string[] {
  const inner = sig.slice(sig.indexOf("(") + 1, sig.lastIndexOf(")"));
  if (!inner.trim()) return [];

  const types: string[] = [];
  let buf = "";
  let depth = 0;
  for (const ch of inner) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) {
      types.push(buf.trim());
      buf = "";
    } else {
      buf += ch;
    }
  }
  if (buf.trim()) types.push(buf.trim());
  return types;
}

/**
 * Get the canonical param type for matching against linking signature types.
 * Recursively expands tuple types.
 */
function canonicalParamType(param: ParamDefinition): string {
  if (!param.type.startsWith("tuple") || !param.components || param.components.length === 0) {
    return param.type;
  }
  const arraySuffix = param.type.slice("tuple".length);
  const inner = param.components.map((c) => canonicalParamType(c)).join(",");
  return `(${inner})${arraySuffix}`;
}

const MAX_CLAMPED_TOTAL = 50;

/**
 * Build clamped function definitions from a linking config and the collected function params.
 * Returns a map of contractName → ClampedFunctionDef[].
 */
export function buildClampedFunctions(
  linkingConfig: LinkingConfig,
  separatedByContract: Record<string, FunctionDefinitionParams[]>,
  adminFunctions: FunctionDefinitionParams[],
  nonSeparatedFunctions: FunctionDefinitionParams[]
): Record<string, ClampedFunctionDef[]> {
  const { groups, composites, links } = linkingConfig;
  const result: Record<string, ClampedFunctionDef[]> = {};
  let totalCount = 0;

  // Build a flat lookup of all functions by contractName
  const allFunctions: FunctionDefinitionParams[] = [
    ...adminFunctions,
    ...nonSeparatedFunctions,
    ...Object.values(separatedByContract).flat(),
  ];

  for (const [contractName, funcLinks] of Object.entries(links)) {
    const defs: ClampedFunctionDef[] = [];

    for (const [funcSig, paramLinks] of Object.entries(funcLinks)) {
      // Parse function name and param types from signature
      const funcName = funcSig.includes("(")
        ? funcSig.slice(0, funcSig.indexOf("("))
        : funcSig;
      const sigParamTypes = parseSignatureParamTypes(funcSig);

      // Find matching FunctionDefinitionParams
      const matchingFn = allFunctions.find((fn) => {
        if (fn.contractName !== contractName) return false;
        if (fn.abi.name !== funcName) return false;
        // Match param types
        const abiTypes = fn.abi.inputs.map((i) => canonicalParamType(i));
        if (abiTypes.length !== sigParamTypes.length) return false;
        return abiTypes.every((t, idx) => t === sigParamTypes[idx]);
      });

      if (!matchingFn) {
        console.warn(
          `[recon-generate] Linking: no matching function found for ${contractName}.${funcSig}, skipping`
        );
        continue;
      }

      // Compute unclamped handler name (same as functionDefinition helper)
      const prefix = handlerPrefix(contractName);
      const unclampedName = `${prefix}_${funcName}`;

      // Compute cartesian product of all parameter labels
      const combos = cartesianProduct(paramLinks);
      if (combos.length === 0) continue;

      for (let idx = 0; idx < combos.length; idx++) {
        if (totalCount >= MAX_CLAMPED_TOTAL) {
          console.warn(
            `[recon-generate] Clamped handler cap reached (${MAX_CLAMPED_TOTAL}). Remaining handlers skipped.`
          );
          break;
        }

        const combo = combos[idx];
        const suffix = combos.length > 1 ? `_clamped_${idx}` : "_clamped";
        const clampedName = `${unclampedName}${suffix}`;

        const entropyParams: string[] = [];
        const bodyLines: string[] = [];
        const callArgs: string[] = [];

        // Process ABI inputs in order
        for (const input of matchingFn.abi.inputs) {
          const paramName = input.name || `arg${matchingFn.abi.inputs.indexOf(input)}`;
          const paramType = canonicalParamType(input);
          const label = combo[paramName];

          if (label) {
            // This param is linked
            const resolved = resolveSource(label.source, groups, composites);
            if (!resolved) {
              bodyLines.push(`// WARN: unresolved source "${label.source}" for ${paramName}`);
              entropyParams.push(`uint256 ${paramName}`);
              callArgs.push(paramName);
              continue;
            }

            switch (label.relation) {
              case "exact":
                bodyLines.push(`${resolved.type} ${paramName} = ${resolved.expr};`);
                callArgs.push(paramName);
                break;
              case "consume_modulo":
                entropyParams.push(`uint256 entropy_${paramName}`);
                bodyLines.push(
                  `uint256 ${paramName} = entropy_${paramName} % ${resolved.expr};`
                );
                callArgs.push(paramName);
                break;
              case "consume_all_but":
                entropyParams.push(`uint256 entropy_${paramName}`);
                bodyLines.push(
                  `uint256 _max_${paramName} = ${resolved.expr};`
                );
                bodyLines.push(
                  `uint256 ${paramName} = _max_${paramName} - (entropy_${paramName} % _max_${paramName});`
                );
                callArgs.push(paramName);
                break;
            }
          } else {
            // Unlinked param — passthrough as raw entropy input
            entropyParams.push(`${paramType} ${paramName}`);
            callArgs.push(paramName);
          }
        }

        defs.push({
          unclampedName,
          clampedName,
          entropyParams,
          bodyLines,
          callArgs,
        });
        totalCount++;
      }

      if (totalCount >= MAX_CLAMPED_TOTAL) break;
    }

    if (defs.length > 0) {
      result[contractName] = defs;
    }
    if (totalCount >= MAX_CLAMPED_TOTAL) break;
  }

  return result;
}
