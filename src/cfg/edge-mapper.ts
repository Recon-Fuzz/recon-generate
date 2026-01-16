/**
 * Edge Mapper - Maps bytecode PCs to CFG edge IDs
 * 
 * Approach using AST-level information:
 * 1. CFG edges have astId (branch condition's AST ID)
 * 2. Source map maps PC → source location → AST ID  
 * 3. For each edge's astId, find the first PC that maps to it
 * 4. That PC is the "branch point" for that edge
 * 
 * At runtime:
 * - Fuzzer hits PC X
 * - Look up: is X a branch point for any edge?
 * - If yes, mark that edge as covered based on which direction was taken
 */

import * as fs from 'fs';
import * as path from 'path';

// ============================================================================
// Types
// ============================================================================

/** Edge info parsed from CFG */
export interface CfgEdge {
  id: string;           // "func_B0_T", etc.
  from: string;         // Source block ID
  to: string;           // Target block ID  
  direction: 'T' | 'F' | 'J';  // True, False, or Jump (unconditional)
  functionName: string;
  astId?: number;       // AST ID of the branch condition
}

/** Branch point mapping for runtime coverage - enhanced with line numbers and body PCs */
export interface BranchPoint {
  /** PC of the branch (JUMPI or first instruction of branch condition) */
  pc: number;
  /** AST ID of the condition */
  astId: number;
  /** Edge ID for true branch (condition != 0, fall through) */
  trueEdge: string;
  /** Edge ID for false branch (condition == 0, jump taken) */  
  falseEdge: string;
  /** Function name */
  function: string;
  /** Block ID where branch occurs */
  block: string;
  /** Line number of the branch condition (1-based) */
  conditionLine?: number;
  /** Line number of the first statement in true branch (1-based) */
  trueBodyLine?: number;
  /** Line number of the first statement in false branch (1-based) */
  falseBodyLine?: number;
  /** First PC of the true branch body (for coverage tracking) */
  trueBodyPc?: number;
  /** First PC of the false branch body (for coverage tracking) */
  falseBodyPc?: number;
  /** Byte offset of condition in source */
  offset?: number;
  /** Length of condition in source */
  length?: number;
}

/** Complete edge mapping for a contract */
export interface EdgeMapping {
  contract: string;
  totalEdges: number;
  /** Branch points - PC → (trueEdge, falseEdge) */
  branches: BranchPoint[];
  /** Quick lookup: PC → branch info */
  pcToBranch: Map<number, BranchPoint>;
  /** Quick lookup: edge ID → PC */
  edgeToPc: Map<string, number>;
}

export interface EdgeMappingManifest {
  generated: string;
  totalContracts: number;
  totalEdges: number;
  contracts: {
    name: string;
    edges: number;
    branches: number;
  }[];
}

// ============================================================================
// CFG Parser
// ============================================================================

/**
 * Parse CFG s-expression to extract edges
 */
export function parseCfgEdges(cfgContent: string): CfgEdge[] {
  const edges: CfgEdge[] = [];
  
  const lines = cfgContent.split('\n');
  for (const line of lines) {
    // Parse edges: (edge "func_B0_T" B0 B1 condition :ast 123)
    // Handle various formats including assert edges like "func_B0_assert0_T"
    // Note: condition can contain nested parentheses, so we can't use [^)]
    // Instead, match :ast at the end or allow optional :ast anywhere
    let edgeMatch = /\(edge\s+"([^"]+)"\s+(\w+)\s+(\w+).*:ast\s+(\d+)/.exec(line);
    if (!edgeMatch) {
      // Try without :ast (edge might not have AST ID)
      edgeMatch = /\(edge\s+"([^"]+)"\s+(\w+)\s+(\w+)/.exec(line);
    }
    
    if (edgeMatch) {
      const [_, edgeId, fromBlock, toBlock, astIdStr] = edgeMatch;
      
      // Parse edge ID to extract function, block, direction
      // Patterns: "func_B0_T", "func_B0_F", "func_B0_J", "func_B0_assert0_T"
      const parts = edgeId.match(/^(.+?)_(B\d+).*?_([TFJ])$/);
      if (parts) {
        const [__, funcName, blockId, dir] = parts;
        
        edges.push({
          id: edgeId,
          from: fromBlock,
          to: toBlock,
          direction: dir as 'T' | 'F' | 'J',
          functionName: funcName,
          astId: astIdStr ? parseInt(astIdStr, 10) : undefined
        });
      }
    }
  }
  
  return edges;
}

// ============================================================================
// Edge Mapper Class
// ============================================================================

export class EdgeMapper {
  private mappings: Map<string, EdgeMapping> = new Map();
  
  /**
   * Load CFG and source map branches, build edge mapping
   */
  async loadContract(
    cfgPath: string,
    branchesPath: string,
    contractName: string
  ): Promise<EdgeMapping> {
    // Load and parse CFG
    const cfgContent = fs.readFileSync(cfgPath, 'utf-8');
    const edges = parseCfgEdges(cfgContent);
    
    // Load branches manifest (from source map)
    const branchManifest = JSON.parse(fs.readFileSync(branchesPath, 'utf-8'));
    const contractBranches = branchManifest.contracts?.find?.(
      (c: any) => c.contract === contractName
    );
    
    if (!contractBranches) {
      throw new Error(`Contract ${contractName} not found in branches.json`);
    }
    
    // Build AST ID → first PC mapping from branches
    // branches.json now contains: { pc, astId, allAstIds, offset, length } for each JUMPI
    // allAstIds contains ALL AST nodes at this source location
    const astIdToPc = new Map<number, number>();
    for (const branch of contractBranches.branches || []) {
      // Include all AST IDs at this location
      const allIds = branch.allAstIds || (branch.astId !== null ? [branch.astId] : []);
      for (const astId of allIds) {
        const existing = astIdToPc.get(astId);
        // Keep the first (lowest) PC for each AST ID
        if (existing === undefined || branch.pc < existing) {
          astIdToPc.set(astId, branch.pc);
        }
      }
    }
    
    // Group CFG edges by astId to find T/F pairs
    const edgesByAstId = new Map<number, { T?: CfgEdge; F?: CfgEdge }>();
    for (const edge of edges) {
      if (edge.astId === undefined) continue;
      if (edge.direction === 'J') continue;  // Skip unconditional jumps
      
      if (!edgesByAstId.has(edge.astId)) {
        edgesByAstId.set(edge.astId, {});
      }
      const group = edgesByAstId.get(edge.astId)!;
      if (edge.direction === 'T') group.T = edge;
      if (edge.direction === 'F') group.F = edge;
    }
    
    // Build branch points by correlating AST IDs
    const branches: BranchPoint[] = [];
    const pcToBranch = new Map<number, BranchPoint>();
    const edgeToPc = new Map<string, number>();
    
    for (const [astId, group] of edgesByAstId) {
      const pc = astIdToPc.get(astId);
      if (pc === undefined) continue;
      if (!group.T && !group.F) continue;
      
      // Use the T edge's info for function/block (they should be the same)
      const refEdge = group.T || group.F!;
      
      // Find the branch info from branches.json to get line number and body PCs
      const branchInfo = contractBranches.branches?.find(
        (b: any) => b.pc === pc || (b.allAstIds && b.allAstIds.includes(astId))
      );
      
      const branchPoint: BranchPoint = {
        pc,
        astId,
        trueEdge: group.T?.id || `${refEdge.functionName}_${refEdge.from}_T`,
        falseEdge: group.F?.id || `${refEdge.functionName}_${refEdge.from}_F`,
        function: refEdge.functionName,
        block: refEdge.from,
        // Include line/offset info if available
        conditionLine: branchInfo?.conditionLine,
        trueBodyLine: branchInfo?.trueBodyLine,
        falseBodyLine: branchInfo?.falseBodyLine,
        trueBodyPc: branchInfo?.trueBodyPc,
        falseBodyPc: branchInfo?.falseBodyPc,
        offset: branchInfo?.offset,
        length: branchInfo?.length
      };
      
      branches.push(branchPoint);
      pcToBranch.set(pc, branchPoint);
      
      // Map both edges to this PC
      if (group.T) edgeToPc.set(group.T.id, pc);
      if (group.F) edgeToPc.set(group.F.id, pc);
    }
    
    const mapping: EdgeMapping = {
      contract: contractName,
      totalEdges: edges.length,
      branches,
      pcToBranch,
      edgeToPc
    };
    
    this.mappings.set(contractName, mapping);
    return mapping;
  }
  
  /**
   * Get mapping for a contract
   */
  getMapping(contractName: string): EdgeMapping | undefined {
    return this.mappings.get(contractName);
  }
  
  /**
   * Look up edge from PC and branch direction
   * @param taken - true if condition was non-zero (fall through), false if jump taken
   */
  pcToEdge(contractName: string, pc: number, taken: boolean): string | undefined {
    const mapping = this.mappings.get(contractName);
    if (!mapping) return undefined;
    
    const branch = mapping.pcToBranch.get(pc);
    if (!branch) return undefined;
    
    return taken ? branch.trueEdge : branch.falseEdge;
  }
  
  /**
   * Look up PC from edge ID
   */
  edgeToPc(contractName: string, edgeId: string): number | undefined {
    const mapping = this.mappings.get(contractName);
    return mapping?.edgeToPc.get(edgeId);
  }
  
  /**
   * Export mappings to JSON for Rust fuzzer
   * Enhanced with line number information for LLM integration
   */
  exportForFuzzer(outputPath: string): void {
    const output: any = {
      generated: new Date().toISOString(),
      totalContracts: 0,
      totalEdges: 0,
      contracts: {}
    };
    
    for (const [name, mapping] of this.mappings) {
      output.totalContracts++;
      output.totalEdges += mapping.totalEdges;
      
      output.contracts[name] = {
        totalEdges: mapping.totalEdges,
        branches: mapping.branches.map(b => ({
          pc: b.pc,
          astId: b.astId,
          trueEdge: b.trueEdge,
          falseEdge: b.falseEdge,
          function: b.function,
          block: b.block,
          // Include line number info for LLM-friendly output
          ...(b.conditionLine !== undefined && { conditionLine: b.conditionLine }),
          ...(b.trueBodyLine !== undefined && { trueBodyLine: b.trueBodyLine }),
          ...(b.falseBodyLine !== undefined && { falseBodyLine: b.falseBodyLine }),
          // Include body PCs for coverage tracking
          ...(b.trueBodyPc !== undefined && { trueBodyPc: b.trueBodyPc }),
          ...(b.falseBodyPc !== undefined && { falseBodyPc: b.falseBodyPc }),
          ...(b.offset !== undefined && { offset: b.offset }),
          ...(b.length !== undefined && { length: b.length })
        }))
      };
    }
    
    fs.writeFileSync(outputPath, JSON.stringify(output, null, 2));
  }
}

// ============================================================================
// CLI Integration
// ============================================================================

export async function generateEdgeMappings(
  reconDir: string,
  contractNames: string[]
): Promise<EdgeMappingManifest> {
  const mapper = new EdgeMapper();
  const branchesPath = path.join(reconDir, 'branches.json');
  
  if (!fs.existsSync(branchesPath)) {
    throw new Error(`branches.json not found in ${reconDir}. Run 'recon-expander sourcemap' first.`);
  }
  
  const results: { name: string; edges: number; branches: number }[] = [];
  
  for (const contractName of contractNames) {
    const cfgPath = path.join(reconDir, `${contractName}.cfg.sexp`);
    if (!fs.existsSync(cfgPath)) {
      console.warn(`Warning: ${cfgPath} not found, skipping`);
      continue;
    }
    
    try {
      const mapping = await mapper.loadContract(cfgPath, branchesPath, contractName);
      results.push({
        name: contractName,
        edges: mapping.totalEdges,
        branches: mapping.branches.length
      });
      console.log(`  ✅ ${contractName}: ${mapping.totalEdges} edges, ${mapping.branches.length} branch points mapped`);
    } catch (err) {
      console.warn(`Warning: Failed to map ${contractName}: ${err}`);
    }
  }
  
  // Export combined mappings
  const edgeMappingPath = path.join(reconDir, 'edge-mappings.json');
  mapper.exportForFuzzer(edgeMappingPath);
  
  return {
    generated: new Date().toISOString(),
    totalContracts: results.length,
    totalEdges: results.reduce((sum, r) => sum + r.edges, 0),
    contracts: results
  };
}
