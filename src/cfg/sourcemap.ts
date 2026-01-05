/**
 * Source Map to AST Mapping
 * 
 * Creates the chain: pc → source map → AST node ID → CFG edge
 * 
 * Solc source map format: "s:l:f:j" where:
 *   s = byte offset in source file
 *   l = length in bytes  
 *   f = source file index
 *   j = jump type (i=into, o=out, -=regular)
 * 
 * AST node src format: "offset:length:fileIndex"
 */

import * as fs from 'fs';

export interface SourceMapEntry {
  offset: number;    // byte offset in source
  length: number;    // length in bytes
  fileIndex: number; // source file index
  jump: string;      // 'i' | 'o' | '-'
  pc: number;        // program counter (bytecode offset)
}

/**
 * Source line information for LLM-friendly output
 */
export interface SourceLineInfo {
  line: number;      // 1-based line number
  column: number;    // 0-based column
  endLine?: number;  // ending line (for multi-line)
  endColumn?: number;
}

/**
 * Convert byte offset to line/column in source file
 * @param source Source file content
 * @param offset Byte offset
 * @returns Line info (1-based line, 0-based column)
 */
export function offsetToLine(source: string, offset: number): SourceLineInfo {
  let line = 1;
  let col = 0;
  let pos = 0;
  
  while (pos < offset && pos < source.length) {
    if (source[pos] === '\n') {
      line++;
      col = 0;
    } else {
      col++;
    }
    pos++;
  }
  
  return { line, column: col };
}

/**
 * Convert byte offset + length to line range
 */
export function offsetToLineRange(source: string, offset: number, length: number): SourceLineInfo {
  const start = offsetToLine(source, offset);
  const end = offsetToLine(source, offset + length);
  return {
    line: start.line,
    column: start.column,
    endLine: end.line,
    endColumn: end.column
  };
}

export interface AstLocation {
  offset: number;
  length: number;
  fileIndex: number;
}

export interface PcToAstMapping {
  contract: string;
  codehash: string;
  // pc -> ast node ID (for branch points)
  pcToAstId: Map<number, number>;
  // ast node ID -> edge ID (from CFG)
  astIdToEdge: Map<number, string>;
  // Combined: pc -> edge ID
  pcToEdge: Map<number, string>;
}

/**
 * Parse a compressed source map string into entries
 * Source maps use compression where empty fields inherit from previous entry
 */
export function parseSourceMap(sourceMapStr: string, bytecode: string): SourceMapEntry[] {
  const entries: SourceMapEntry[] = [];
  const parts = sourceMapStr.split(';');
  
  // Track current values (for compression)
  let s = 0, l = 0, f = 0, j = '-';
  let pc = 0;
  
  // Calculate instruction sizes from bytecode
  const bytecodeHex = bytecode.startsWith('0x') ? bytecode.slice(2) : bytecode;
  const bytes = Buffer.from(bytecodeHex, 'hex');
  
  for (let i = 0; i < parts.length && pc < bytes.length; i++) {
    const part = parts[i];
    
    if (part !== '') {
      const fields = part.split(':');
      // Check field exists AND is not empty before parsing
      // Otherwise keep the previous value (source map compression)
      if (fields[0] && fields[0] !== '') s = parseInt(fields[0], 10);
      if (fields[1] && fields[1] !== '') l = parseInt(fields[1], 10);
      if (fields[2] && fields[2] !== '') f = parseInt(fields[2], 10);
      if (fields[3] && fields[3] !== '') j = fields[3];
    }
    
    entries.push({ offset: s, length: l, fileIndex: f, jump: j, pc });
    
    // Advance PC by instruction size
    const opcode = bytes[pc];
    if (opcode >= 0x60 && opcode <= 0x7f) {
      // PUSH1 - PUSH32: opcode + data bytes
      pc += 1 + (opcode - 0x5f);
    } else {
      pc += 1;
    }
  }
  
  return entries;
}

/**
 * Parse AST node's src field
 */
export function parseAstSrc(src: string): AstLocation | null {
  if (!src) return null;
  const parts = src.split(':');
  if (parts.length < 3) return null;
  return {
    offset: parseInt(parts[0], 10),
    length: parseInt(parts[1], 10),
    fileIndex: parseInt(parts[2], 10)
  };
}

/**
 * Build a map from source location to AST node IDs
 * Only includes nodes we care about (branch conditions, statements)
 * Uses iterative traversal to avoid stack overflow on large ASTs
 */
export function buildAstLocationMap(ast: any): Map<string, number[]> {
  const locToNodes = new Map<string, number[]>();
  
  // Use a work queue instead of recursion to avoid stack overflow
  const workQueue: any[] = [ast];
  const visited = new Set<any>();
  
  while (workQueue.length > 0) {
    const node = workQueue.pop();
    
    if (!node || typeof node !== 'object') continue;
    
    // Avoid infinite loops from circular references
    if (visited.has(node)) continue;
    visited.add(node);
    
    // Get source location key
    if (node.src && node.id !== undefined) {
      const loc = parseAstSrc(node.src);
      if (loc) {
        const key = `${loc.fileIndex}:${loc.offset}:${loc.length}`;
        if (!locToNodes.has(key)) {
          locToNodes.set(key, []);
        }
        locToNodes.get(key)!.push(node.id);
      }
    }
    
    // Add children to work queue
    for (const [key, value] of Object.entries(node)) {
      if (key === 'src' || key === 'id') continue;
      if (Array.isArray(value)) {
        for (const item of value) {
          if (item && typeof item === 'object') {
            workQueue.push(item);
          }
        }
      } else if (typeof value === 'object' && value !== null) {
        workQueue.push(value);
      }
    }
  }
  
  return locToNodes;
}

/**
 * Find AST node ID at a specific source map entry
 */
export function findAstNodeAtLocation(
  entry: SourceMapEntry,
  locToNodes: Map<string, number[]>
): number | null {
  // Exact match first
  const exactKey = `${entry.fileIndex}:${entry.offset}:${entry.length}`;
  const exactNodes = locToNodes.get(exactKey);
  if (exactNodes && exactNodes.length > 0) {
    return exactNodes[0];
  }
  
  // If no exact match, find containing node (smallest that contains this offset)
  let bestNode: number | null = null;
  let bestSize = Infinity;
  
  for (const [key, nodeIds] of locToNodes) {
    const [fileIdx, offset, length] = key.split(':').map(Number);
    if (fileIdx !== entry.fileIndex) continue;
    
    // Check if this node contains our entry's offset
    if (offset <= entry.offset && entry.offset < offset + length) {
      if (length < bestSize) {
        bestSize = length;
        bestNode = nodeIds[0];
      }
    }
  }
  
  return bestNode;
}

/**
 * Find ALL AST node IDs at a specific source map entry
 * Returns all nodes that match exactly or contain this location
 */
export function findAllAstNodesAtLocation(
  entry: SourceMapEntry,
  locToNodes: Map<string, number[]>
): number[] {
  const result: number[] = [];
  
  // Exact match first
  const exactKey = `${entry.fileIndex}:${entry.offset}:${entry.length}`;
  const exactNodes = locToNodes.get(exactKey);
  if (exactNodes && exactNodes.length > 0) {
    result.push(...exactNodes);
  }
  
  // Also include smallest containing nodes (might have different IDs)
  let bestSize = Infinity;
  let containingNodes: number[] = [];
  
  for (const [key, nodeIds] of locToNodes) {
    const [fileIdx, offset, length] = key.split(':').map(Number);
    if (fileIdx !== entry.fileIndex) continue;
    
    // Check if this node contains our entry's offset
    if (offset <= entry.offset && entry.offset < offset + length) {
      if (length < bestSize) {
        bestSize = length;
        containingNodes = [...nodeIds];
      } else if (length === bestSize) {
        containingNodes.push(...nodeIds);
      }
    }
  }
  
  // Add containing nodes that aren't already in result
  for (const nodeId of containingNodes) {
    if (!result.includes(nodeId)) {
      result.push(nodeId);
    }
  }
  
  return result;
}

/**
 * Identify JUMPI instructions (branch points) from bytecode
 */
export function findJumpiPcs(bytecode: string): number[] {
  const bytecodeHex = bytecode.startsWith('0x') ? bytecode.slice(2) : bytecode;
  const bytes = Buffer.from(bytecodeHex, 'hex');
  const jumpis: number[] = [];
  
  let pc = 0;
  while (pc < bytes.length) {
    const opcode = bytes[pc];
    
    if (opcode === 0x57) { // JUMPI
      jumpis.push(pc);
    }
    
    // Advance PC
    if (opcode >= 0x60 && opcode <= 0x7f) {
      pc += 1 + (opcode - 0x5f);
    } else {
      pc += 1;
    }
  }
  
  return jumpis;
}

/**
 * Build complete PC → Edge mapping for a contract
 */
export function buildPcToEdgeMapping(
  contractName: string,
  bytecode: string,
  sourceMap: string,
  ast: any,
  cfgEdges: Map<number, string> // astId → edgeId
): PcToAstMapping {
  // Parse source map
  const entries = parseSourceMap(sourceMap, bytecode);
  
  // Build AST location index
  const locToNodes = buildAstLocationMap(ast);
  
  // Find all JUMPI instructions
  const jumpis = findJumpiPcs(bytecode);
  
  // Build mappings
  const pcToAstId = new Map<number, number>();
  const pcToEdge = new Map<number, string>();
  
  for (const jumpiPc of jumpis) {
    // Find the source map entry for this PC
    const entry = entries.find(e => e.pc === jumpiPc);
    if (!entry) continue;
    
    // Find AST node at this location
    const astId = findAstNodeAtLocation(entry, locToNodes);
    if (astId === null) continue;
    
    pcToAstId.set(jumpiPc, astId);
    
    // Check if this AST ID maps to a CFG edge
    const edgeId = cfgEdges.get(astId);
    if (edgeId) {
      pcToEdge.set(jumpiPc, edgeId);
    }
  }
  
  return {
    contract: contractName,
    codehash: '', // Will be filled by caller
    pcToAstId,
    astIdToEdge: cfgEdges,
    pcToEdge
  };
}

/**
 * Load build-info and extract source maps for all contracts
 */
export function loadBuildInfoSourceMaps(buildInfoPath: string): Map<string, {
  bytecode: string;
  sourceMap: string;
  sourceFile: string;
}> {
  const content = fs.readFileSync(buildInfoPath, 'utf-8');
  const buildInfo = JSON.parse(content);
  
  const result = new Map<string, { bytecode: string; sourceMap: string; sourceFile: string }>();
  
  const contracts = buildInfo.output?.contracts || {};
  
  for (const [sourceFile, fileContracts] of Object.entries(contracts as any)) {
    for (const [contractName, contractData] of Object.entries(fileContracts as any)) {
      const deployed = (contractData as any).evm?.deployedBytecode;
      if (!deployed?.object || !deployed?.sourceMap) continue;
      
      result.set(contractName, {
        bytecode: deployed.object,
        sourceMap: deployed.sourceMap,
        sourceFile
      });
    }
  }
  
  return result;
}

/**
 * Branch statement info with line numbers for LLM-friendly output
 */
export interface BranchStatementInfo {
  pc: number;
  astId: number | null;
  /** All AST IDs at this source location (for matching with CFG edges) */
  allAstIds: number[];
  offset: number;
  length: number;
  /** Source file index (for multi-file contracts with inheritance) */
  fileIndex: number;
  /** Condition line number (1-based) - the line containing the branch condition */
  conditionLine?: number;
  /** First line of the true branch body (1-based) */
  trueBodyLine?: number;
  /** First line of the false branch body (1-based) */
  falseBodyLine?: number;
  /** First PC of the true branch body (for coverage tracking) */
  trueBodyPc?: number;
  /** First PC of the false branch body (for coverage tracking) */
  falseBodyPc?: number;
  /** Function name this branch belongs to (from AST) */
  functionName?: string;
}

/**
 * Info about an IfStatement's bodies - AST IDs, lines, and PCs
 */
export interface IfStatementBodyInfo {
  conditionLine: number;
  trueBodyLine: number;
  trueBodyAstId?: number;
  falseBodyLine?: number;  // undefined if no else clause
  falseBodyAstId?: number;
  // These will be filled in after we have the source map
  trueBodyPc?: number;
  falseBodyPc?: number;
}

/**
 * Build a map from AST IDs (of IfStatement, condition, or body) to body info
 * This allows us to look up body info from any related AST ID
 * Uses iterative traversal to avoid stack overflow on large ASTs
 */
function buildIfStatementMap(
  ast: any,
  sourceContent: string
): Map<number, IfStatementBodyInfo> {
  const result = new Map<number, IfStatementBodyInfo>();
  
  // Helper to get first statement's AST ID from a body (which might be Block or single statement)
  function getFirstStatementAstId(body: any): number | undefined {
    if (!body) return undefined;
    // If it's a Block with statements, get the first statement
    if (body.nodeType === 'Block' && body.statements?.length > 0) {
      return body.statements[0].id;
    }
    // Otherwise it's a single statement, use the body itself
    return body.id;
  }
  
  // Use a work queue instead of recursion to avoid stack overflow
  const workQueue: any[] = [ast];
  const visited = new Set<any>();
  
  while (workQueue.length > 0) {
    const node = workQueue.pop();
    
    if (!node || typeof node !== 'object') continue;
    
    // Avoid infinite loops from circular references
    if (visited.has(node)) continue;
    visited.add(node);
    
    if (node.nodeType === 'IfStatement' && node.src) {
      // Parse src: "offset:length:fileIndex"
      const [offsetStr] = node.src.split(':');
      const condOffset = parseInt(offsetStr, 10);
      const condLine = offsetToLine(sourceContent, condOffset).line;
      
      // Get true body first line and AST ID (of the first actual statement)
      let trueBodyLine = condLine; // fallback
      let trueBodyAstId: number | undefined;
      if (node.trueBody?.src) {
        const [trueOffset] = node.trueBody.src.split(':');
        trueBodyLine = offsetToLine(sourceContent, parseInt(trueOffset, 10)).line;
        // Get the first statement's AST ID, not the Block's ID
        trueBodyAstId = getFirstStatementAstId(node.trueBody);
      }
      
      // Get false body first line and AST ID (if exists)
      let falseBodyLine: number | undefined;
      let falseBodyAstId: number | undefined;
      if (node.falseBody?.src) {
        const [falseOffset] = node.falseBody.src.split(':');
        falseBodyLine = offsetToLine(sourceContent, parseInt(falseOffset, 10)).line;
        // Get the first statement's AST ID, not the Block's ID
        falseBodyAstId = getFirstStatementAstId(node.falseBody);
      }
      
      const info: IfStatementBodyInfo = { 
        conditionLine: condLine, 
        trueBodyLine, 
        trueBodyAstId,
        falseBodyLine,
        falseBodyAstId
      };
      
      // Map the IfStatement ID itself
      if (node.id) result.set(node.id, info);
      // Map the condition ID
      if (node.condition?.id) result.set(node.condition.id, info);
      // Map trueBody ID
      if (node.trueBody?.id) result.set(node.trueBody.id, info);
      // Map falseBody ID
      if (node.falseBody?.id) result.set(node.falseBody.id, info);
    }
    
    // Add children to work queue
    for (const key of Object.keys(node)) {
      const child = node[key];
      if (Array.isArray(child)) {
        for (const item of child) {
          if (item && typeof item === 'object') {
            workQueue.push(item);
          }
        }
      } else if (child && typeof child === 'object') {
        workQueue.push(child);
      }
    }
  }
  
  return result;
}

/**
 * Build a map from AST ID to first PC that maps to it
 * Uses source map entries and AST location map to correlate
 */
function buildAstIdToPcMap(
  entries: SourceMapEntry[],
  locToNodes: Map<string, number[]>
): Map<number, number> {
  const astIdToPc = new Map<number, number>();
  
  for (const entry of entries) {
    // Find AST nodes at this source location
    const key = `${entry.fileIndex}:${entry.offset}:${entry.length}`;
    const nodeIds = locToNodes.get(key);
    
    if (nodeIds) {
      for (const astId of nodeIds) {
        // Keep the first (lowest) PC for each AST ID
        if (!astIdToPc.has(astId)) {
          astIdToPc.set(astId, entry.pc);
        }
      }
    }
  }
  
  return astIdToPc;
}

/**
 * Output format for the fuzzer - compact branch-focused format
 * Enhanced with line numbers for LLM integration
 */
export interface BranchMapping {
  // Contract name
  contract: string;
  // Source file
  sourceFile: string;
  // File index in source map (primary file)
  fileIndex: number;
  // JUMPI PC -> branch info with line numbers
  branches: BranchStatementInfo[];
  // Total instruction count
  totalInstructions: number;
  // Deployed bytecode (for edge mapper to analyze jump destinations)
  bytecode?: string;
}

/**
 * Generate compact branch mapping (only JUMPI instructions)
 * Enhanced with line numbers for LLM-friendly output
 * @param allAsts - Map of fileIndex -> AST for all source files (for multi-file contracts)
 * @param sourceContents - Map of fileIndex -> source file content (for line number calculation)
 */
export function generateBranchMapping(
  contractName: string,
  bytecode: string,
  sourceMap: string,
  sourceFile: string,
  ast: any,
  allAsts?: Map<number, any>,
  sourceContents?: Map<number, string>
): BranchMapping {
  const entries = parseSourceMap(sourceMap, bytecode);
  const jumpis = findJumpiPcs(bytecode);
  
  // Build location maps for all ASTs (for multi-file inheritance)
  // Key format: "fileIndex:offset:length" -> node IDs
  const locToNodes = new Map<string, number[]>();
  
  // Add main AST
  const mainLocMap = buildAstLocationMap(ast);
  for (const [key, nodes] of mainLocMap) {
    locToNodes.set(key, nodes);
  }
  
  // Add inherited/imported ASTs if provided
  if (allAsts) {
    for (const [fileIdx, fileAst] of allAsts) {
      const fileLocMap = buildAstLocationMap(fileAst);
      for (const [key, nodes] of fileLocMap) {
        // Key already includes fileIndex, so just merge
        if (!locToNodes.has(key)) {
          locToNodes.set(key, nodes);
        } else {
          // Merge node IDs (shouldn't happen often)
          locToNodes.get(key)!.push(...nodes);
        }
      }
    }
  }
  
  // Get file index from first entry (primary file)
  const fileIndex = entries.length > 0 ? entries[0].fileIndex : 0;
  
  // Build AST ID → first PC map (for finding body PCs)
  const astIdToPc = buildAstIdToPcMap(entries, locToNodes);
  
  // Build IfStatement maps for all source files (for body line lookup)
  const ifStatementMaps = new Map<number, Map<number, IfStatementBodyInfo>>();
  if (sourceContents) {
    // Main AST
    const mainSource = sourceContents.get(fileIndex);
    if (mainSource) {
      ifStatementMaps.set(fileIndex, buildIfStatementMap(ast, mainSource));
    }
    // Inherited/imported ASTs
    if (allAsts) {
      for (const [fileIdx, fileAst] of allAsts) {
        const source = sourceContents.get(fileIdx);
        if (source && !ifStatementMaps.has(fileIdx)) {
          ifStatementMaps.set(fileIdx, buildIfStatementMap(fileAst, source));
        }
      }
    }
  }
  
  const branches: BranchMapping['branches'] = [];
  
  for (const jumpiPc of jumpis) {
    const entry = entries.find(e => e.pc === jumpiPc);
    if (!entry) continue;
    
    // Get ALL AST nodes at this location (CFG might use different node than first)
    const allAstIds = findAllAstNodesAtLocation(entry, locToNodes);
    const astId = allAstIds.length > 0 ? allAstIds[0] : null;
    
    // Calculate line number if source content is available
    let conditionLine: number | undefined;
    let trueBodyLine: number | undefined;
    let falseBodyLine: number | undefined;
    let trueBodyPc: number | undefined;
    let falseBodyPc: number | undefined;
    
    if (sourceContents && sourceContents.has(entry.fileIndex)) {
      const source = sourceContents.get(entry.fileIndex)!;
      const lineInfo = offsetToLine(source, entry.offset);
      conditionLine = lineInfo.line;
      
      // Try to find IfStatement body info from any of the AST IDs at this location
      const ifMap = ifStatementMaps.get(entry.fileIndex);
      if (ifMap) {
        for (const id of allAstIds) {
          const bodyInfo = ifMap.get(id);
          if (bodyInfo) {
            trueBodyLine = bodyInfo.trueBodyLine;
            falseBodyLine = bodyInfo.falseBodyLine;
            // Look up PCs for body AST IDs
            if (bodyInfo.trueBodyAstId !== undefined) {
              trueBodyPc = astIdToPc.get(bodyInfo.trueBodyAstId);
            }
            if (bodyInfo.falseBodyAstId !== undefined) {
              falseBodyPc = astIdToPc.get(bodyInfo.falseBodyAstId);
            }
            break;  // Found it
          }
        }
      }
    }
    
    branches.push({
      pc: jumpiPc,
      astId,
      allAstIds,
      offset: entry.offset,
      length: entry.length,
      fileIndex: entry.fileIndex,
      conditionLine,
      trueBodyLine,
      falseBodyLine,
      trueBodyPc,
      falseBodyPc
    });
  }
  
  return {
    contract: contractName,
    sourceFile,
    fileIndex,
    branches,
    totalInstructions: entries.length,
    // Include bytecode for edge mapper to analyze jump destinations
    bytecode: bytecode.startsWith('0x') ? bytecode : '0x' + bytecode
  };
}

/**
 * Output format for the fuzzer
 */
export interface SourceMapOutput {
  contract: string;
  sourceFile: string;
  // Map from PC to { astId, edgeId?, fileIndex, offset, length }
  pcMappings: {
    pc: number;
    astId: number | null;
    edgeId: string | null;
    file: number;
    offset: number;
    length: number;
    isJumpi: boolean;
  }[];
  // JUMPI PCs for quick lookup
  jumpiPcs: number[];
}

/**
 * Generate complete source mapping for a contract
 */
export function generateSourceMapping(
  contractName: string,
  bytecode: string,
  sourceMap: string,
  sourceFile: string,
  ast: any,
  cfgEdges?: Map<number, string>
): SourceMapOutput {
  const entries = parseSourceMap(sourceMap, bytecode);
  const locToNodes = buildAstLocationMap(ast);
  const jumpis = new Set(findJumpiPcs(bytecode));
  
  const pcMappings: SourceMapOutput['pcMappings'] = [];
  
  for (const entry of entries) {
    const astId = findAstNodeAtLocation(entry, locToNodes);
    const edgeId = astId && cfgEdges ? cfgEdges.get(astId) || null : null;
    
    pcMappings.push({
      pc: entry.pc,
      astId,
      edgeId,
      file: entry.fileIndex,
      offset: entry.offset,
      length: entry.length,
      isJumpi: jumpis.has(entry.pc)
    });
  }
  
  return {
    contract: contractName,
    sourceFile,
    pcMappings,
    jumpiPcs: Array.from(jumpis)
  };
}
