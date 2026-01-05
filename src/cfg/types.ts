// ============================================================================
// S-Expression AST (for output)
// ============================================================================

export type SExpr = 
  | { atom: string }                          // identifier, literal
  | { list: SExpr[] }                         // (op arg1 arg2 ...)
  | { comment: string };                      // ; comment

// Helper constructors
export const atom = (s: string): SExpr => ({ atom: s });
export const list = (...args: SExpr[]): SExpr => ({ list: args });
export const comment = (s: string): SExpr => ({ comment: s });

// ============================================================================
// Symbolic Expressions (internal representation before s-expr conversion)
// ============================================================================

export type SymExpr =
  | { kind: 'var'; name: string; type: string }
  | { kind: 'lit'; value: string; type: string }                    // "0x123" or "42"
  | { kind: 'bool'; value: boolean }
  | { kind: 'binop'; op: BinOp; left: SymExpr; right: SymExpr; checked: boolean; signed: boolean }
  | { kind: 'unop'; op: UnOp; arg: SymExpr }
  | { kind: 'select'; array: SymExpr; index: SymExpr }              // array/mapping read
  | { kind: 'ite'; cond: SymExpr; then: SymExpr; else: SymExpr }    // if-then-else
  | { kind: 'call'; target: string; method: string; args: SymExpr[]; callType: CallType; contract?: string }  // contract: resolved contract name
  | { kind: 'field'; base: SymExpr; field: string }                 // struct.field
  | { kind: 'cast'; toType: string; arg: SymExpr }
  | { kind: 'keccak'; arg: SymExpr }                                // unsolvable marker
  | { kind: 'external_return'; target: string; method: string; args: SymExpr[]; ssaId: string }
  | { kind: 'loop'; var: string; start: SymExpr; bound: SymExpr; body: string };  // symbolic loop

export type BinOp = 
  | 'add' | 'sub' | 'mul' | 'div' | 'mod' | 'exp'
  | 'eq' | 'ne' | 'lt' | 'le' | 'gt' | 'ge'
  | 'and' | 'or' | 'xor' | 'shl' | 'shr'
  | 'land' | 'lor';  // logical and/or

export type UnOp = 'not' | 'neg' | 'bnot';  // logical not, negation, bitwise not

export type CallType = 'internal' | 'library' | 'external' | 'constructor';

// ============================================================================
// CFG Structures
// ============================================================================

export interface BasicBlock {
  id: string;                       // "B0", "B1", ...
  statements: CFGStatement[];       // SSA statements
  terminator: Terminator;
  astIds: number[];                 // AST node IDs for source mapping
}

export type CFGStatement =
  | { kind: 'let'; name: string; type: string; expr: SymExpr }
  | { kind: 'store'; target: SymExpr; index: SymExpr; value: SymExpr }  // mapping/array write
  | { kind: 'assign'; target: string; value: SymExpr }                  // state var write
  | { kind: 'call'; expr: SymExpr }                                     // void call (side effects)
  | { kind: 'assume'; cond: SymExpr; reason?: string; revertEdge?: string };  // require/assert, revertEdge for tracking

export type Terminator =
  | { kind: 'branch'; cond: SymExpr; trueBlock: string; falseBlock: string }
  | { kind: 'jump'; target: string }
  | { kind: 'return'; values: SymExpr[] }
  | { kind: 'revert'; reason?: string }
  | { kind: 'placeholder' };  // modifier _; placeholder

// ============================================================================
// Coverage & Path Tracking
// ============================================================================

/**
 * A CoverageEdge represents one branch outcome.
 * Covering an edge means executing that branch direction.
 */
export interface CoverageEdge {
  id: string;                       // Unique ID: "func_B0_T", "func_B0_F"
  from: string;                     // Source block
  to: string;                       // Target block
  condition: SymExpr;               // Condition that must be true to take this edge
  functionName: string;             // Which function this belongs to
  astId?: number;                   // Source location
}

/**
 * A CompletePath is a sequence of edges from entry to exit.
 * This is what we enumerate for "n paths total".
 */
export interface CompletePath {
  id: string;                       // "P1", "P2", ...
  edges: string[];                  // Edge IDs in order
  entryBlock: string;               // Usually "B0"
  exitBlock: string;                // Block with return/revert
  pathCondition: SymExpr;           // AND of all edge conditions
  outcome: 'success' | 'revert';    // Does this path return or revert?
  solvable: boolean;                // False if contains keccak or unsupported
}

/**
 * Snapshot of state at a block entry - for mid-point solving.
 */
export interface StateSnapshot {
  atBlock: string;                  // Block ID
  variables: Map<string, SymExpr>;  // SSA state
  pathCondition: SymExpr;           // Accumulated condition to reach here
  coveredBy: string[];              // Corpus entry IDs that reached here
}

// ============================================================================
// External Call Oracle
// ============================================================================

/**
 * Observed return values from external calls (from tracing).
 */
export interface ExternalCallOracle {
  target: string;                   // Contract address or name
  method: string;                   // Function signature
  argPatterns: string[];            // Argument patterns (for matching)
  observedReturns: string[];        // Concrete return values seen
}

// ============================================================================
// Function CFG
// ============================================================================

/**
 * Loop summary for symbolic reasoning
 */
export interface LoopInfo {
  id: string;                       // Loop ID: "L0", "L1", ...
  headerBlock: string;              // Block containing loop condition
  exitBlock: string;                // Block after loop
  condition: SymExpr;               // Loop continuation condition
  inductionVar?: string;            // Loop variable (e.g., "i_1")
  bound?: SymExpr;                  // Loop bound expression if detectable
  bodyBlocks: string[];             // Blocks in the loop body
}

export interface FunctionCFG {
  contract: string;
  name: string;
  selector: string;
  visibility: 'public' | 'external' | 'internal' | 'private';
  params: { name: string; type: string }[];
  returns: { name?: string; type: string }[];
  
  // CFG structure
  blocks: Map<string, BasicBlock>;
  entryBlock: string;
  
  // Coverage tracking
  edges: CoverageEdge[];
  paths: CompletePath[];
  
  // For solving
  externalCalls: { target: string; method: string; ssaVar: string }[];
  hasKeccak: boolean;               // Contains unsolvable keccak
  
  // Call tree integration (from your existing analyzer)
  internalCalls: { 
    target: string;           // Function signature
    contract: string;         // Resolved contract name
    callType: 'internal' | 'super' | 'library' | 'modifier' | 'constructor';
    args: SymExpr[];
  }[];
  modifiers: string[];
  
  // Ternary expressions that need edge coverage (ite with branches)
  ternaryEdges: CoverageEdge[];
  
  // Loop information for symbolic reasoning
  loops: LoopInfo[];
}

// ============================================================================
// Contract Module (complete output)
// ============================================================================

/**
 * Variable role classification for solver
 */
export type VarRole = 'input' | 'local' | 'state' | 'global' | 'external';

/**
 * Variable metadata for solver
 */
export interface VarInfo {
  name: string;            // SSA name (e.g., "balances_1")
  baseName: string;        // Base name without SSA suffix (e.g., "balances")
  role: VarRole;           // Classification
  type: string;            // Solidity type
  slot?: number;           // Storage slot (for state vars)
  isMapping?: boolean;     // Is this a mapping access?
  keyTypes?: string[];     // Key types for mappings
}

export interface ContractModule {
  name: string;
  solidityVersion: string;
  
  // State (includes inherited state vars with their defining contract)
  // Only mutable storage variables have slots
  stateVars: { name: string; type: string; slot?: number; contract?: string }[];
  mappings: { name: string; keyType: string; valueType: string; slot?: number; contract?: string }[];
  
  // Constant variables - compile-time known, embedded in bytecode
  // value is the literal value if extractable
  constants?: { name: string; type: string; value?: string; contract?: string }[];
  
  // Immutable variables - set in constructor, stored in bytecode (not storage)
  // Solver needs to read these from constructor execution or bytecode
  immutables?: { name: string; type: string; contract?: string }[];
  
  // Functions
  functions: FunctionCFG[];
  
  // Summary for fuzzer
  totalPaths: number;
  totalEdges: number;
  
  // External call oracle (populated from tracing)
  oracle: ExternalCallOracle[];
  
  // Variable role information for solver (SSA name -> role info)
  varRoles?: Map<string, VarInfo>;
}

// ============================================================================
// SSA Context (for building)
// ============================================================================

export interface SSAContext {
  counter: Map<string, number>;     // variable -> current version
  types: Map<string, string>;       // variable -> type
  blockCounter: number;
  pathCounter: number;
  edgeCounter: number;
}

export function freshSSA(ctx: SSAContext, base: string, type: string): string {
  const count = (ctx.counter.get(base) || 0) + 1;
  ctx.counter.set(base, count);
  const name = `${base}_${count}`;
  ctx.types.set(name, type);
  return name;
}

export function currentSSA(ctx: SSAContext, base: string): string {
  // If variable hasn't been assigned yet, return _0 (initial/undefined state)
  // This ensures the first freshSSA returns _1, which will be different
  const count = ctx.counter.get(base) ?? 0;
  return `${base}_${count}`;
}

export function newBlock(ctx: SSAContext): string {
  return `B${ctx.blockCounter++}`;
}

export function newPath(ctx: SSAContext): string {
  return `P${ctx.pathCounter++}`;
}

export function newEdge(ctx: SSAContext, funcName: string, from: string, dir: 'T' | 'F' | 'J'): string {
  return `${funcName}_${from}_${dir}`;
}
