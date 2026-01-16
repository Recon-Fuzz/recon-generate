/**
 * Unified Coverage Map Generator
 * 
 * Creates a single coverage-map.json that combines:
 * - branches.json (PC → AST mapping, line numbers)
 * - edge-mappings.json (PC → Edge ID mapping from CFG)
 * 
 * This eliminates the need for two separate JSON files and ensures
 * the Rust fuzzer has all coverage information in one place.
 */

import * as fs from 'fs';
import * as path from 'path';
import { BranchPoint } from './edge-mapper';

// ============================================================================
// Types
// ============================================================================

/** Unified branch info combining branches.json and edge-mappings.json data */
export interface UnifiedBranch {
  /** PC of the JUMPI instruction */
  pc: number;
  /** AST node ID */
  astId: number | null;
  /** All AST IDs at this source location */
  allAstIds: number[];
  /** Source byte offset */
  offset: number;
  /** Source byte length */
  length: number;
  /** Source file index */
  fileIndex: number;
  /** Line number of the branch condition (1-based) */
  conditionLine?: number;
  
  // === Edge info (from CFG correlation) ===
  /** Edge ID when branch is taken (true) */
  trueEdge?: string;
  /** Edge ID when branch is not taken (false) */
  falseEdge?: string;
  /** Function name containing this branch */
  function?: string;
  /** Block ID in CFG */
  block?: string;
  
  // === Body info ===
  /** Line number of the first statement in true branch */
  trueBodyLine?: number;
  /** Line number of the first statement in false branch */
  falseBodyLine?: number;
  /** First PC of the true branch body */
  trueBodyPc?: number;
  /** First PC of the false branch body */
  falseBodyPc?: number;
  
  // === Metadata ===
  /** Whether this is an assertion (require/assert) - FALSE branch is the bug-finding path */
  isAssertion?: boolean;
}

/** Per-contract unified coverage data */
export interface UnifiedContractCoverage {
  /** Contract name */
  name: string;
  /** Source file path */
  sourceFile: string;
  /** Total edges (2 per branch: true + false) */
  totalEdges: number;
  /** All branches with unified info */
  branches: UnifiedBranch[];
}

/** Unified coverage manifest */
export interface UnifiedCoverageManifest {
  /** Generation timestamp */
  generated: string;
  /** Schema version for forward compatibility */
  version: string;
  /** Total contracts */
  totalContracts: number;
  /** Total branch points */
  totalBranches: number;
  /** Total edges (branch directions) */
  totalEdges: number;
  /** Per-contract coverage data */
  contracts: { [name: string]: UnifiedContractCoverage };
}

// ============================================================================
// Generation
// ============================================================================

/**
 * Generate unified coverage map by merging branches.json and edge-mappings.json
 * Can be called after both files exist, or during the "all" command
 */
export async function generateUnifiedCoverageMap(
  reconDir: string,
  branchesData?: any,
  edgeMappingsData?: any
): Promise<UnifiedCoverageManifest> {
  // Load branches.json if not provided
  if (!branchesData) {
    const branchesPath = path.join(reconDir, 'branches.json');
    if (!fs.existsSync(branchesPath)) {
      throw new Error(`branches.json not found in ${reconDir}`);
    }
    branchesData = JSON.parse(fs.readFileSync(branchesPath, 'utf-8'));
  }
  
  // Load edge-mappings.json if not provided (optional - might not exist)
  if (!edgeMappingsData) {
    const edgeMappingsPath = path.join(reconDir, 'edge-mappings.json');
    if (fs.existsSync(edgeMappingsPath)) {
      edgeMappingsData = JSON.parse(fs.readFileSync(edgeMappingsPath, 'utf-8'));
    }
  }
  
  // Build lookup maps from edge-mappings
  // Primary: PC → edge info
  // Fallback: AST ID → edge info (handles PC mismatches between branches.json and edge-mappings.json)
  const pcToEdgeInfo = new Map<string, BranchPoint>(); // key: "contractName:pc"
  const astIdToEdgeInfo = new Map<string, BranchPoint>(); // key: "contractName:astId"
  
  if (edgeMappingsData?.contracts) {
    for (const [contractName, contractData] of Object.entries(edgeMappingsData.contracts as any)) {
      const branches = (contractData as any).branches || [];
      for (const branch of branches) {
        const pcKey = `${contractName}:${branch.pc}`;
        pcToEdgeInfo.set(pcKey, branch);
        
        // Also index by AST ID for fallback lookup
        if (branch.astId !== undefined && branch.astId !== null) {
          const astKey = `${contractName}:${branch.astId}`;
          astIdToEdgeInfo.set(astKey, branch);
        }
      }
    }
  }
  
  // Merge data
  const unifiedContracts: { [name: string]: UnifiedContractCoverage } = {};
  let totalBranches = 0;
  let totalEdges = 0;
  
  for (const contract of branchesData.contracts || []) {
    const contractName = contract.contract;
    const unifiedBranches: UnifiedBranch[] = [];
    
    for (const branch of contract.branches || []) {
      // Look up edge info - try PC first, then fallback to AST ID
      const pcKey = `${contractName}:${branch.pc}`;
      let edgeInfo = pcToEdgeInfo.get(pcKey);
      
      // If PC lookup fails, try AST ID lookup (handles PC mismatches)
      if (!edgeInfo && branch.astId !== undefined && branch.astId !== null) {
        const astKey = `${contractName}:${branch.astId}`;
        edgeInfo = astIdToEdgeInfo.get(astKey);
      }
      
      // Also try allAstIds if primary astId didn't match
      if (!edgeInfo && branch.allAstIds?.length > 0) {
        for (const astId of branch.allAstIds) {
          const astKey = `${contractName}:${astId}`;
          edgeInfo = astIdToEdgeInfo.get(astKey);
          if (edgeInfo) break;
        }
      }
      
      // Determine if this is an assertion branch
      // Assertions have edge IDs containing "assert" - the FALSE branch is the bug path
      const isAssertion = edgeInfo?.trueEdge?.includes('assert') || 
                          edgeInfo?.falseEdge?.includes('assert') ||
                          false;
      
      const unified: UnifiedBranch = {
        pc: branch.pc,
        astId: branch.astId,
        allAstIds: branch.allAstIds || [],
        offset: branch.offset,
        length: branch.length,
        fileIndex: branch.fileIndex,
        conditionLine: branch.conditionLine,
        
        // Edge info (from edge-mappings.json)
        trueEdge: edgeInfo?.trueEdge,
        falseEdge: edgeInfo?.falseEdge,
        function: edgeInfo?.function,
        block: edgeInfo?.block,
        
        // Body info (can come from either source)
        trueBodyLine: branch.trueBodyLine ?? edgeInfo?.trueBodyLine,
        falseBodyLine: branch.falseBodyLine ?? edgeInfo?.falseBodyLine,
        trueBodyPc: branch.trueBodyPc ?? edgeInfo?.trueBodyPc,
        falseBodyPc: branch.falseBodyPc ?? edgeInfo?.falseBodyPc,
        
        // Metadata
        isAssertion,
      };
      
      unifiedBranches.push(unified);
    }
    
    // Count edges: each branch with edge info has 2 edges, others have 2 potential directions
    const edgesForContract = unifiedBranches.length * 2;
    
    unifiedContracts[contractName] = {
      name: contractName,
      sourceFile: contract.sourceFile,
      totalEdges: edgesForContract,
      branches: unifiedBranches,
    };
    
    totalBranches += unifiedBranches.length;
    totalEdges += edgesForContract;
  }
  
  const manifest: UnifiedCoverageManifest = {
    generated: new Date().toISOString(),
    version: '1.0',
    totalContracts: Object.keys(unifiedContracts).length,
    totalBranches,
    totalEdges,
    contracts: unifiedContracts,
  };
  
  return manifest;
}

/**
 * Write unified coverage map to file
 */
export function writeUnifiedCoverageMap(
  reconDir: string,
  manifest: UnifiedCoverageManifest
): void {
  const outputPath = path.join(reconDir, 'coverage-map.json');
  fs.writeFileSync(outputPath, JSON.stringify(manifest, null, 2));
  console.log(`   ✅ Unified coverage map written to ${outputPath}`);
}

/**
 * Generate unified coverage map directly from branch and edge data
 * Called during the "all" command to avoid re-reading JSON files
 */
export function createUnifiedFromMemory(
  branchManifest: any,
  edgeMappings: any | null
): UnifiedCoverageManifest {
  return generateUnifiedCoverageMapSync(branchManifest, edgeMappings);
}

/** Synchronous version for in-memory data */
function generateUnifiedCoverageMapSync(
  branchesData: any,
  edgeMappingsData: any | null
): UnifiedCoverageManifest {
  // Build PC → edge info lookup
  const pcToEdgeInfo = new Map<string, any>();
  
  if (edgeMappingsData?.contracts) {
    for (const [contractName, contractData] of Object.entries(edgeMappingsData.contracts as any)) {
      const branches = (contractData as any).branches || [];
      for (const branch of branches) {
        const key = `${contractName}:${branch.pc}`;
        pcToEdgeInfo.set(key, branch);
      }
    }
  }
  
  // Merge data
  const unifiedContracts: { [name: string]: UnifiedContractCoverage } = {};
  let totalBranches = 0;
  let totalEdges = 0;
  
  for (const contract of branchesData.contracts || []) {
    const contractName = contract.contract;
    const unifiedBranches: UnifiedBranch[] = [];
    
    for (const branch of contract.branches || []) {
      const edgeKey = `${contractName}:${branch.pc}`;
      const edgeInfo = pcToEdgeInfo.get(edgeKey);
      
      const isAssertion = edgeInfo?.trueEdge?.includes('assert') || 
                          edgeInfo?.falseEdge?.includes('assert') ||
                          false;
      
      const unified: UnifiedBranch = {
        pc: branch.pc,
        astId: branch.astId,
        allAstIds: branch.allAstIds || [],
        offset: branch.offset,
        length: branch.length,
        fileIndex: branch.fileIndex,
        conditionLine: branch.conditionLine,
        trueEdge: edgeInfo?.trueEdge,
        falseEdge: edgeInfo?.falseEdge,
        function: edgeInfo?.function,
        block: edgeInfo?.block,
        trueBodyLine: branch.trueBodyLine ?? edgeInfo?.trueBodyLine,
        falseBodyLine: branch.falseBodyLine ?? edgeInfo?.falseBodyLine,
        trueBodyPc: branch.trueBodyPc ?? edgeInfo?.trueBodyPc,
        falseBodyPc: branch.falseBodyPc ?? edgeInfo?.falseBodyPc,
        isAssertion,
      };
      
      unifiedBranches.push(unified);
    }
    
    const edgesForContract = unifiedBranches.length * 2;
    
    unifiedContracts[contractName] = {
      name: contractName,
      sourceFile: contract.sourceFile,
      totalEdges: edgesForContract,
      branches: unifiedBranches,
    };
    
    totalBranches += unifiedBranches.length;
    totalEdges += edgesForContract;
  }
  
  return {
    generated: new Date().toISOString(),
    version: '1.0',
    totalContracts: Object.keys(unifiedContracts).length,
    totalBranches,
    totalEdges,
    contracts: unifiedContracts,
  };
}
