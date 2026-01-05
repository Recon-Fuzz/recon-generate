/**
 * CFG Module - Coverage-Directed Fuzzing IR
 * 
 * Exports:
 * - CFGBuilder: Builds CFG from AST + CallTree
 * - emitContract: Outputs s-expression format
 * - emitPathToSMT: Outputs SMT-LIB2 for solver
 * - EdgeMapper: Maps bytecode PCs to CFG edges
 * - UnifiedCoverage: Generates coverage-map.json
 */

export * from './types';
export { CFGBuilder } from './builder';
export { emitContract, emitPathToSMT } from './emitter';
export * from './edge-mapper';
export * from './unified-coverage';

// Re-export for convenience
import { CFGBuilder } from './builder';
import { emitContract } from './emitter';
import { ContractModule } from './types';
import { ContractDefinition } from 'solc-typed-ast';
import { CallTreeData } from '../types';

/**
 * High-level API: Build CFG and emit s-expr in one call
 */
export function buildAndEmitCFG(
  contract: ContractDefinition,
  callTrees: CallTreeData[]
): { module: ContractModule; sexpr: string } {
  const builder = new CFGBuilder();
  const module = builder.buildContract(contract, callTrees);
  const sexpr = emitContract(module);
  return { module, sexpr };
}

/**
 * Summary for fuzzer: "n paths total, m edges"
 */
export function getCoverageSummary(module: ContractModule): {
  totalPaths: number;
  totalEdges: number;
  solvablePaths: number;
  unsolvablePaths: number;
  functionsWithKeccak: string[];
} {
  let solvable = 0;
  let unsolvable = 0;
  const keccakFuncs: string[] = [];
  
  for (const func of module.functions) {
    if (func.hasKeccak) {
      keccakFuncs.push(func.name);
    }
    for (const path of func.paths) {
      if (path.solvable) {
        solvable++;
      } else {
        unsolvable++;
      }
    }
  }
  
  return {
    totalPaths: module.totalPaths,
    totalEdges: module.totalEdges,
    solvablePaths: solvable,
    unsolvablePaths: unsolvable,
    functionsWithKeccak: keccakFuncs
  };
}
