#!/usr/bin/env node
/**
 * Recon Expander
 * 
 * Generates CFGs and coverage-map.json for coverage-directed fuzzing.
 * Auto-detects Foundry project in current directory or parent directories.
 * 
 * Usage: recon-expander
 */

import * as fs from 'fs';
import * as path from 'path';
import {
  ASTReader,
  ContractDefinition,
  ContractKind,
  FunctionVisibility
} from 'solc-typed-ast';

import { getDefinitions, getSignature, getFoundryConfig } from './utils';
import { CallTreeData } from './types';
import { buildCallTree, CallTreeBuilderContext } from './analyzer/call-tree-builder';
import { buildAndEmitCFG, getCoverageSummary } from './cfg';

// Functions to exclude from CFG analysis (harness setup, not coverage targets)
const EXCLUDED_FUNCTIONS = new Set([
  'setUp', 'targetContracts', 'targetSelectors', 'targetSenders',
  'targetInterfaces', 'targetArtifacts', 'targetArtifactSelectors',
  'excludeContracts', 'excludeSelectors', 'excludeSenders',
  'excludeArtifacts', 'excludeArtifactSelectors', 'vm', 'kevm', 'stdstore', 
  'stdChainsInitialized', 'stdChains'
]);

// ============================================================================
// Project Detection
// ============================================================================

function findFoundryProject(startDir: string = process.cwd()): string | null {
  let dir = startDir;
  while (dir !== path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, 'foundry.toml'))) {
      return dir;
    }
    dir = path.dirname(dir);
  }
  return null;
}

function findBuildInfo(projectDir: string, outDir: string = 'out'): string | null {
  const buildInfoDir = path.join(projectDir, outDir, 'build-info');
  if (!fs.existsSync(buildInfoDir)) return null;
  
  const files = fs.readdirSync(buildInfoDir).filter(f => f.endsWith('.json'));
  if (files.length === 0) return null;
  
  // Return the most recent build-info file
  const sorted = files.sort((a, b) => {
    const statA = fs.statSync(path.join(buildInfoDir, a));
    const statB = fs.statSync(path.join(buildInfoDir, b));
    return statB.mtimeMs - statA.mtimeMs;
  });
  
  return path.join(buildInfoDir, sorted[0]);
}

function loadBuildInfo(buildInfoPath: string): any {
  const content = fs.readFileSync(buildInfoPath, 'utf-8');
  const buildInfo = JSON.parse(content);
  return buildInfo.output || buildInfo;
}

// ============================================================================
// Contract Discovery
// ============================================================================

interface SourceContract {
  contract: ContractDefinition;
  sourcePath: string;
}

function getAllSourceContracts(sourceUnits: any[], astData: any): SourceContract[] {
  const results: SourceContract[] = [];
  const sources = astData.sources || {};
  
  for (const su of sourceUnits) {
    const sourcePath = Object.keys(sources).find(key => {
      const src = sources[key];
      return src?.ast?.id === su.id;
    }) || '';
    
    // Only include contracts from src/ directory
    if (!sourcePath.startsWith('src/')) continue;
    
    for (const contract of su.vContracts) {
      if (contract.kind === ContractKind.Interface || contract.abstract) continue;
      if (contract.kind === ContractKind.Library) continue;
      results.push({ contract, sourcePath });
    }
  }
  
  return results;
}

// ============================================================================
// Call Tree Building
// ============================================================================

function buildCallTreesForContract(contract: ContractDefinition): CallTreeData[] {
  const callTrees: CallTreeData[] = [];
  const inheritedFunctions = getDefinitions(contract, 'vFunctions', false).reverse() as any[];
  const processedSignatures = new Set<string>();
  
  for (const func of [...contract.vFunctions, ...inheritedFunctions]) {
    if (!func.implemented || !func.vBody) continue;
    if (EXCLUDED_FUNCTIONS.has(func.name)) continue;
    
    const signature = getSignature(func);
    if (processedSignatures.has(signature)) continue;
    processedSignatures.add(signature);
    
    if (func.visibility === FunctionVisibility.Public || 
        func.visibility === FunctionVisibility.External) {
      const context: CallTreeBuilderContext = {
        nodeCounter: { value: 0 },
        contract,
        callStack: [],
        activeNodes: new Map<number, number>()
      };
      
      const callTree = buildCallTree(func, [], undefined, undefined, context);
      callTrees.push({ contract: contract.name, function: func, callTree });
    }
  }
  
  return callTrees;
}

// ============================================================================
// Main
// ============================================================================

export interface SourcemapOptions {
  outputDir?: string;
  verbose?: boolean;
}

export async function runSourcemap(foundryRoot: string, options: SourcemapOptions = {}): Promise<void> {
  const { verbose = false } = options;
  
  console.log(`\n🚀 Recon-Expander: Coverage Map Generation`);
  console.log('═'.repeat(60));
  
  const projectDir = foundryRoot;
  const outputDir = options.outputDir || path.join(projectDir, '.recon');
  
  if (verbose) {
    console.log(`[VERBOSE] Foundry root: ${foundryRoot}`);
    console.log(`[VERBOSE] Output dir: ${outputDir}`);
  }
  
  const foundryConfig = await getFoundryConfig(projectDir);
  const forgeOutDir = foundryConfig.out || 'out';

  console.log(`📁 Project: ${projectDir}`);
  console.log(`📂 Output:  ${outputDir}`);

  const startTime = Date.now();

  // Find build info
  const buildInfoPath = findBuildInfo(projectDir, forgeOutDir);
  if (!buildInfoPath) {
    throw new Error(`No build-info found in ${projectDir}/${forgeOutDir}/build-info/. Run "forge build" first to generate build artifacts.`);
  }
  
  console.log(`📂 Found build-info: ${path.basename(buildInfoPath)}`);
  
  // Load AST
  const astData = loadBuildInfo(buildInfoPath);
  const reader = new ASTReader();
  const skipPatterns = ['forge-std/', 'lib/forge-std/'];
  const filteredSources: any = {};
  
  for (const [key, content] of Object.entries(astData.sources as any)) {
    const shouldSkip = skipPatterns.some(p => key.includes(p));
    if (shouldSkip) continue;
    
    const ast = (content as any).ast || (content as any).legacyAST;
    if (ast && (ast.nodeType === 'SourceUnit' || ast.name === 'SourceUnit')) {
      filteredSources[key] = content;
    }
  }
  
  const sourceUnits = reader.read({ sources: filteredSources });
  
  // Get all source contracts
  const srcContracts = getAllSourceContracts(sourceUnits, astData);
  console.log(`\n🎯 Found ${srcContracts.length} contracts under src/`);
  
  // Create output directory
  if (!fs.existsSync(outputDir)) {
    fs.mkdirSync(outputDir, { recursive: true });
  }
  
  // Step 1: Build CFGs
  console.log(`\n${'─'.repeat(60)}`);
  console.log(`📊 Step 1/3: Generating Control Flow Graphs...`);
  console.log(`${'─'.repeat(60)}`);
  
  let totalFunctions = 0;
  let totalPaths = 0;
  let totalEdges = 0;
  const results: { name: string; funcs: number; paths: number }[] = [];
  
  for (const { contract } of srcContracts) {
    try {
      const callTrees = buildCallTreesForContract(contract);
      if (callTrees.length === 0) continue;
      
      const { module, sexpr } = buildAndEmitCFG(contract, callTrees);
      const summary = getCoverageSummary(module);
      
      const outFile = path.join(outputDir, `${contract.name}.cfg.sexp`);
      fs.writeFileSync(outFile, sexpr);
      
      totalFunctions += module.functions.length;
      totalPaths += summary.totalPaths;
      totalEdges += summary.totalEdges;
      
      results.push({ name: contract.name, funcs: module.functions.length, paths: summary.totalPaths });
    } catch (e) {
      console.log(`   ⚠️  Skipped ${contract.name}: ${(e as Error).message}`);
    }
  }
  
  console.log(`   ✅ ${results.length} contracts, ${totalFunctions} functions, ${totalPaths} paths`);
  
  // Write aggregate manifest
  const aggregateManifest = {
    generated: new Date().toISOString(),
    totalContracts: results.length,
    totalFunctions,
    totalPaths,
    totalEdges,
    contracts: results.map(r => ({ name: r.name, functions: r.funcs, paths: r.paths }))
  };
  fs.writeFileSync(path.join(outputDir, 'manifest.json'), JSON.stringify(aggregateManifest, null, 2));
  
  // Step 2: Generate Branch Mappings
  console.log(`\n${'─'.repeat(60)}`);
  console.log(`🗺️  Step 2/3: Generating Branch Mappings...`);
  console.log(`${'─'.repeat(60)}`);
  
  const { loadBuildInfoSourceMaps, generateBranchMapping } = await import('./cfg/sourcemap');
  
  const sourceMaps = loadBuildInfoSourceMaps(buildInfoPath);
  const contractsToProcess = Array.from(sourceMaps.keys()).filter(name => {
    const mapData = sourceMaps.get(name);
    return mapData && mapData.sourceFile.startsWith('src/');
  });
  
  // Build source contents for line number calculation
  const sourceContents = new Map<number, string>();
  const sourceList: string[] = astData.sourceList || Object.keys(astData.sources || {});
  for (let i = 0; i < sourceList.length; i++) {
    const sourcePath = sourceList[i];
    const fullPath = path.join(projectDir, sourcePath);
    if (fs.existsSync(fullPath)) {
      sourceContents.set(i, fs.readFileSync(fullPath, 'utf-8'));
    }
  }
  
  const allBranches: any[] = [];
  let totalBranches = 0;
  
  for (const contractName of contractsToProcess) {
    const mapData = sourceMaps.get(contractName);
    if (!mapData) continue;
    
    const ast = astData.sources?.[mapData.sourceFile]?.ast;
    const branchMapping = generateBranchMapping(
      contractName, mapData.bytecode, mapData.sourceMap, mapData.sourceFile,
      ast, undefined, sourceContents
    );
    
    allBranches.push(branchMapping);
    totalBranches += branchMapping.branches.length;
  }
  
  const branchManifest = {
    generated: new Date().toISOString(),
    totalContracts: contractsToProcess.length,
    totalBranches,
    contracts: allBranches
  };
  fs.writeFileSync(path.join(outputDir, 'branches.json'), JSON.stringify(branchManifest, null, 2));
  console.log(`   ✅ ${contractsToProcess.length} contracts, ${totalBranches} branches`);
  
  // Step 3: Generate Edge Mappings and Unified Coverage Map
  console.log(`\n${'─'.repeat(60)}`);
  console.log(`🔗 Step 3/3: Generating Coverage Map...`);
  console.log(`${'─'.repeat(60)}`);
  
  let edgeMappingsData: any = null;
  
  const cfgFiles = fs.readdirSync(outputDir).filter(f => f.endsWith('.cfg.sexp'));
  const contractNames = cfgFiles.map(f => f.replace('.cfg.sexp', ''));
  
  if (contractNames.length > 0) {
    try {
      const { generateEdgeMappings } = await import('./cfg/edge-mapper');
      const result = await generateEdgeMappings(outputDir, contractNames);
      console.log(`   📍 ${result.totalContracts} contracts, ${result.totalEdges} edges`);
      
      const edgeMappingsPath = path.join(outputDir, 'edge-mappings.json');
      if (fs.existsSync(edgeMappingsPath)) {
        edgeMappingsData = JSON.parse(fs.readFileSync(edgeMappingsPath, 'utf-8'));
      }
    } catch (e) {
      console.log(`   ⚠️  Edge mapping failed: ${(e as Error).message}`);
    }
  }
  
  // Generate unified coverage map
  try {
    const { createUnifiedFromMemory, writeUnifiedCoverageMap } = await import('./cfg/unified-coverage');
    const unifiedManifest = createUnifiedFromMemory(branchManifest, edgeMappingsData);
    writeUnifiedCoverageMap(outputDir, unifiedManifest);
    console.log(`   📈 coverage-map.json: ${unifiedManifest.totalBranches} branches, ${unifiedManifest.totalEdges} edges`);
  } catch (e) {
    console.log(`   ⚠️  Unified coverage map failed: ${(e as Error).message}`);
  }
  
  // Final summary
  const elapsed = ((Date.now() - startTime) / 1000).toFixed(2);
  console.log(`\n${'═'.repeat(60)}`);
  console.log(`✅ Done in ${elapsed}s`);
  console.log(`${'═'.repeat(60)}`);
  console.log(`\n📁 Output: ${outputDir}/`);
  console.log(`   ├── coverage-map.json   ← Fuzzer reads this`);
  console.log(`   ├── *.cfg.sexp          CFG for solver`);
  console.log(`   └── manifest.json       Stats`);
  console.log(`\n💡 Usage: recon <project> --cfgDirectedEnable=true`);
}

// CLI entry point when run directly
if (require.main === module) {
  const projectDir = findFoundryProject();
  if (!projectDir) {
    console.error(`❌ No Foundry project found (no foundry.toml)`);
    console.error(`   Run this command from within a Foundry project directory.`);
    process.exit(1);
  }
  runSourcemap(projectDir).catch(err => {
    console.error('Error:', err.message || err);
    process.exit(1);
  });
}
