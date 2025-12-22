/**
 * Path Generator
 * 
 * Generates minimal paths needed for 100% branch coverage.
 * Output is optimized for LLM consumption.
 */

import { exec } from 'child_process';
import * as fs from 'fs/promises';
import * as path from 'path';
import {
    ASTReader,
    ContractDefinition,
    FunctionDefinition,
    FunctionVisibility,
    SourceUnit,
    FunctionCall,
    MemberAccess,
    Block,
    UncheckedBlock,
    IfStatement,
    Expression,
    Identifier,
    BinaryOperation,
    Literal,
    IndexAccess,
    FunctionCallKind,
    UnaryOperation,
    Return,
    RevertStatement,
    Statement,
    ModifierInvocation,
    TryStatement
} from 'solc-typed-ast';
import { buildCallTree, CallTreeBuilderContext } from './analyzer/call-tree-builder';
import { CallTree } from './types';
import { toSource, getDefinitions, highLevelCall, getEnvPath } from './utils';

export interface RunPathsOptions {
    dryRun?: boolean;
    maxPaths?: number;
}

// ==================== Output Types ====================

/** Simple output: function name -> array of path condition strings */
export type PathOutput = Record<string, string[]>;

// ==================== Internal Types ====================

interface PathCondition {
    original: string;
    resolved: string;
    mustBeTrue: boolean;
}

interface PathState {
    id: number;
    conditions: PathCondition[];
    requires: PathCondition[];
    terminated: boolean;
    result?: 'success' | 'revert';
}

interface EnumeratedPath {
    id: number;
    conditions: PathCondition[];
    requires: PathCondition[];
    result: 'success' | 'revert';
}

// Contracts to skip (test helpers)
const SKIP_CONTRACTS = new Set(['IHevm', 'Vm', 'StdChains', 'StdCheatsSafe', 'StdCheats']);

// ==================== Helpers ====================

const runCmd = (cmd: string, cwd: string): Promise<void> => {
    return new Promise((resolve, reject) => {
        exec(cmd, { cwd, env: { ...process.env, PATH: getEnvPath() } }, (err, _stdout, stderr) => {
            if (err) {
                reject(new Error(stderr || err.message));
            } else {
                resolve();
            }
        });
    });
};

const loadLatestSourceUnits = async (
    foundryRoot: string,
): Promise<SourceUnit[]> => {
    const outDir = path.join(foundryRoot, '.recon', 'out');
    const buildInfoDir = path.join(outDir, 'build-info');
    let files: { name: string; path: string; mtime: Date }[] = [];

    try {
        const entries = await fs.readdir(buildInfoDir);
        const jsonFiles = entries.filter((f) => f.endsWith('.json'));
        files = await Promise.all(jsonFiles.map(async (f) => ({
            name: f,
            path: path.join(buildInfoDir, f),
            mtime: (await fs.stat(path.join(buildInfoDir, f))).mtime,
        })));
    } catch (e) {
        throw new Error(`No build-info directory found at ${buildInfoDir}: ${e}`);
    }

    if (files.length === 0) {
        throw new Error(`No build-info JSON files found in ${buildInfoDir}.`);
    }

    const latestFile = files.sort((a, b) => b.mtime.getTime() - a.mtime.getTime())[0].path;
    const fileContent = await fs.readFile(latestFile, 'utf-8');
    const buildInfo = JSON.parse(fileContent);
    const buildOutput = buildInfo.output ?? buildInfo;

    if (!buildOutput) {
        throw new Error(`Build-info file ${latestFile} is missing output data.`);
    }

    const filteredAstData: any = { ...buildOutput };
    if (filteredAstData.sources) {
        const validSources: any = {};
        for (const [key, content] of Object.entries(filteredAstData.sources as any)) {
            const ast = (content as any).ast || (content as any).legacyAST || (content as any).AST;
            if (ast && (ast.nodeType === 'SourceUnit' || ast.name === 'SourceUnit')) {
                validSources[key] = content;
            }
        }
        filteredAstData.sources = validSources;
    }

    const reader = new ASTReader();
    return reader.read(filteredAstData);
};

// ==================== Main Entry ====================

export const runPaths = async (
    foundryRoot: string,
    cryticName: string,
    suiteNameSnake?: string,
    options: RunPathsOptions = {},
): Promise<void> => {
    const buildCmd = `forge build --contracts ${cryticName} --build-info --out .recon/out`.replace(/\s+/g, ' ').trim();
    await runCmd(buildCmd, foundryRoot);

    const sourceUnits = await loadLatestSourceUnits(foundryRoot);
    if (!sourceUnits || sourceUnits.length === 0) {
        throw new Error('No source units were produced from the Crytic build; cannot generate paths.');
    }

    // Find target contract
    const targetContract = findContract(sourceUnits, cryticName);
    if (!targetContract) {
        throw new Error(`Contract ${cryticName} not found`);
    }

    // Get target functions (including inherited ones)
    const allFunctions = getDefinitions(targetContract, 'vFunctions') as FunctionDefinition[];
    const targetFunctions = allFunctions.filter(f =>
        f.visibility === FunctionVisibility.Public &&
        f.implemented &&
        !f.name.startsWith('_')
    );

    // Process each function
    const output: PathOutput = {};
    let totalPaths = 0;

    if (options.dryRun) {
        console.log(`[dry-run] Crytic contract: ${cryticName}`);
        console.log(`[dry-run] Target functions (${targetFunctions.length}):`);
        for (const func of targetFunctions) {
            const externalCall = findExternalCall(func);
            const extLabel = externalCall ? `${externalCall.contract}.${externalCall.function}` : 'none';
            console.log(`  - ${func.name} -> external call: ${extLabel}`);
        }
        console.log('[dry-run] Skipping path enumeration.');
        return;
    }

    const maxPaths = options.maxPaths && options.maxPaths > 0 ? options.maxPaths : undefined;

    for (const func of targetFunctions) {
        // Find external call
        const externalCall = findExternalCall(func);
        if (!externalCall) continue;

        // Build call tree for external function
        const extFunc = findFunction(sourceUnits, externalCall.contract, externalCall.function);
        if (!extFunc) continue;

        const extContract = findContract(sourceUnits, externalCall.contract);
        if (!extContract) continue;

        // Build call tree context
        const context: CallTreeBuilderContext = {
            nodeCounter: { value: 0 },
            contract: extContract,
            callStack: [],
            activeNodes: new Map()
        };

        const callTree = buildCallTree(extFunc, [], undefined, undefined, context);

        // Build param mapping
        const paramMapping = buildParamMapping(func, externalCall);

        // Enumerate paths with optional cap
        const enumerator = new PathEnumerator(sourceUnits, paramMapping, maxPaths);
        const paths = enumerator.enumerate(callTree);

        if (paths.length === 0) continue;

        // Simple output - combined string
        const simplified = simplifyPaths(paths);
        
        // Skip if no real branches (only "true")
        if (simplified.length === 1 && simplified[0] === 'true') continue;

        output[func.name] = simplified;
        totalPaths += simplified.length;

        if (enumerator.wasTruncated()) {
            console.warn(`[recon-generate] Warning: Path enumeration for ${func.name} reached the max limit${maxPaths ? ` (${maxPaths})` : ''} and was truncated.`);
        }
    }

    const pathsName = suiteNameSnake ? `recon-${suiteNameSnake}-paths.json` : 'recon-paths.json';
    const pathsFilePath = path.join(foundryRoot, pathsName);
    await fs.writeFile(pathsFilePath, JSON.stringify(output, null, 2));
    console.log(`[recon-generate] Wrote paths file to ${pathsFilePath} (total paths: ${totalPaths})`);
};

// ==================== Source Helpers ====================

function findContract(units: SourceUnit[], name: string): ContractDefinition | null {
    for (const unit of units) {
        for (const contract of unit.vContracts) {
            if (contract.name === name) return contract;
        }
    }
    return null;
}

function findFunction(units: SourceUnit[], contractName: string, funcName: string): FunctionDefinition | null {
    const contract = findContract(units, contractName);
    if (!contract) return null;

    for (const func of contract.vFunctions) {
        if (func.name === funcName && func.implemented) return func;
    }

    // Check base contracts
    for (const baseContract of contract.vLinearizedBaseContracts) {
        if (baseContract.id === contract.id) continue;
        for (const f of baseContract.vFunctions) {
            if (f.name === funcName && f.implemented) return f;
        }
    }

    return null;
}

// ==================== External Call Detection ====================

interface ExternalCallInfo {
    contract: string;
    function: string;
    args: Expression[];
}

function findExternalCall(func: FunctionDefinition): ExternalCallInfo | null {
    if (!func.vBody) return null;

    const calls = func.vBody.getChildrenByType(FunctionCall);
    for (const call of calls) {
        const expr = call.vExpression;
        if (expr instanceof MemberAccess) {
            const baseType = (expr.vExpression as any).typeString || '';
            if (baseType.startsWith('contract ')) {
                const match = baseType.match(/contract\s+(\w+)/);
                if (match && !SKIP_CONTRACTS.has(match[1])) {
                    return {
                        contract: match[1],
                        function: expr.memberName,
                        args: call.vArguments as Expression[]
                    };
                }
            }
        }
    }
    return null;
}

function buildParamMapping(func: FunctionDefinition, extCall: ExternalCallInfo): Map<string, string> {
    const mapping = new Map<string, string>();
    for (const param of func.vParameters.vParameters) {
        mapping.set(param.name, param.name);
    }
    return mapping;
}

// ==================== Path Enumeration ====================

class PathEnumerator {
    private sourceUnits: SourceUnit[];
    private paramMap: Map<string, string>;
    private pathIdCounter = 0;
    private branchPoints = 0;
    private maxPaths?: number;
    private truncated = false;

    constructor(sourceUnits: SourceUnit[], paramMap: Map<string, string>, maxPaths?: number) {
        this.sourceUnits = sourceUnits;
        this.paramMap = new Map(paramMap);
        this.maxPaths = maxPaths;
    }

    enumerate(callTree: CallTree): EnumeratedPath[] {
        this.pathIdCounter = 0;
        this.branchPoints = 0;
        this.truncated = false;
        
        const paths = this.processCallTree(callTree);
        return paths
            .filter(p => p.result === 'success')
            .map(p => ({ id: p.id, conditions: p.conditions, requires: p.requires, result: p.result! }));
    }

    wasTruncated(): boolean {
        return this.truncated;
    }

    private processCallTree(node: CallTree): PathState[] {
        const def = node.definition;
        
        // Process children first (leaf to root)
        const childPathsMap = new Map<number, PathState[]>();
        for (const child of node.children) {
            if (child.fnCall instanceof ModifierInvocation) continue;
            
            const savedMap = new Map(this.paramMap);
            this.updateParamMap(child);
            const childPaths = this.processCallTree(child);
            childPathsMap.set(child.nodeId, childPaths);
            this.paramMap = savedMap;
        }

        // Process function body
        const firstId = ++this.pathIdCounter;
        if (this.maxPaths && firstId > this.maxPaths) {
            this.truncated = true;
            return [];
        }

        let activePaths: PathState[] = [{
            id: firstId,
            conditions: [],
            requires: [],
            terminated: false
        }];

        if (def.vBody) {
            activePaths = this.walkBlock(def.vBody, activePaths, node, childPathsMap);
        }

        // Mark non-terminated as success
        for (const p of activePaths) {
            if (!p.terminated) {
                p.terminated = true;
                p.result = 'success';
            }
        }

        return activePaths;
    }

    private updateParamMap(node: CallTree) {
        const params = node.definition.vParameters.vParameters;
        const args = node.callArgs;
        for (let i = 0; i < params.length && i < args.length; i++) {
            if (params[i].name && args[i]) {
                this.paramMap.set(params[i].name, this.resolveExpr(args[i] as Expression));
            }
        }
    }

    private walkBlock(block: Block | UncheckedBlock, paths: PathState[], node: CallTree, childPaths: Map<number, PathState[]>): PathState[] {
        for (const stmt of block.vStatements) {
            if (paths.every(p => p.terminated)) break;
            paths = this.processStatement(stmt, paths, node, childPaths);
        }
        return paths;
    }

    private processStatement(stmt: Statement, paths: PathState[], node: CallTree, childPaths: Map<number, PathState[]>): PathState[] {
        if (stmt instanceof IfStatement) {
            return this.handleIf(stmt, paths, node, childPaths);
        }
        if (stmt instanceof TryStatement) {
            return this.handleTryCatch(stmt, paths, node, childPaths);
        }
        if (stmt instanceof Return) {
            for (const p of paths) if (!p.terminated) { p.terminated = true; p.result = 'success'; }
            return paths;
        }
        if (stmt instanceof RevertStatement) {
            for (const p of paths) if (!p.terminated) { p.terminated = true; p.result = 'revert'; }
            return paths;
        }
        if (stmt instanceof Block || stmt instanceof UncheckedBlock) {
            return this.walkBlock(stmt, paths, node, childPaths);
        }
        
        // Check for require/assert
        paths = this.checkRequire(stmt, paths);
        
        // Check for external calls (add as constraint - must succeed)
        paths = this.checkExternalCalls(stmt, paths);
        
        // Check for internal calls
        paths = this.checkInternalCalls(stmt, paths, node, childPaths);
        
        return paths;
    }

    private handleTryCatch(stmt: TryStatement, paths: PathState[], node: CallTree, childPaths: Map<number, PathState[]>): PathState[] {
        this.branchPoints++;
        
        // Get the external call expression
        const extCall = stmt.vExternalCall;
        const callExpr = this.formatExternalCall(extCall);
        
        const results: PathState[] = [];
        
        for (const path of paths) {
            if (path.terminated) { results.push(path); continue; }
            
            // Process each clause
            for (const clause of stmt.vClauses) {
                if (clause.errorName === '') {
                    // Success clause (try block) - external call succeeds
                    const nextId = ++this.pathIdCounter;
                    if (this.maxPaths && nextId > this.maxPaths) {
                        this.truncated = true;
                        continue;
                    }
                    const successPath: PathState = {
                        id: nextId,
                        conditions: [...path.conditions, { 
                            original: callExpr, 
                            resolved: callExpr, 
                            mustBeTrue: true 
                        }],
                        requires: [...path.requires],
                        terminated: false
                    };
                    const successResults = this.walkBlock(clause.vBlock, [successPath], node, childPaths);
                    results.push(...successResults);
                } else {
                    // Catch clause - external call fails
                    const nextCatchId = ++this.pathIdCounter;
                    if (this.maxPaths && nextCatchId > this.maxPaths) {
                        this.truncated = true;
                        continue;
                    }
                    const catchPath: PathState = {
                        id: nextCatchId,
                        conditions: [...path.conditions, { 
                            original: callExpr, 
                            resolved: callExpr, 
                            mustBeTrue: false  // negated - call failed
                        }],
                        requires: [...path.requires],
                        terminated: false
                    };
                    const catchResults = this.walkBlock(clause.vBlock, [catchPath], node, childPaths);
                    results.push(...catchResults);
                }
            }
        }
        
        return results;
    }

    private checkExternalCalls(stmt: Statement, paths: PathState[]): PathState[] {
        // Find all function calls in this statement
        const calls = (stmt as any).getChildrenByType?.(FunctionCall) || [];
        
        for (const call of calls) {
            // Check if it's a high-level external call
            if (highLevelCall(call)) {
                const callExpr = this.formatExternalCall(call);
                
                // Add as a constraint - external call must succeed
                for (const p of paths) {
                    if (!p.terminated) {
                        p.requires.push({ 
                            original: callExpr, 
                            resolved: callExpr, 
                            mustBeTrue: true 
                        });
                    }
                }
            }
        }
        
        return paths;
    }

    private formatExternalCall(call: FunctionCall): string {
        if (call.vExpression instanceof MemberAccess) {
            const base = call.vExpression.vExpression;
            const func = call.vExpression.memberName;
            const baseStr = this.resolveExpr(base as Expression);
            const args = call.vArguments.map(a => this.resolveExpr(a as Expression)).join(', ');
            return `${baseStr}.${func}(${args})`;
        }
        return this.safeToSource(call);
    }

    private handleIf(stmt: IfStatement, paths: PathState[], node: CallTree, childPaths: Map<number, PathState[]>): PathState[] {
        this.branchPoints++;
        const condOrig = this.safeToSource(stmt.vCondition);
        const condResolved = this.resolveExpr(stmt.vCondition);
        
        const results: PathState[] = [];
        
        for (const path of paths) {
            if (path.terminated) { results.push(path); continue; }
            
            // True branch
            const nextIdTrue = ++this.pathIdCounter;
            if (this.maxPaths && nextIdTrue > this.maxPaths) {
                this.truncated = true;
                break;
            }
            const truePath: PathState = {
                id: nextIdTrue,
                conditions: [...path.conditions, { original: condOrig, resolved: condResolved, mustBeTrue: true }],
                requires: [...path.requires],
                terminated: false
            };
            if (stmt.vTrueBody) {
                const trueResults = stmt.vTrueBody instanceof Block || stmt.vTrueBody instanceof UncheckedBlock
                    ? this.walkBlock(stmt.vTrueBody, [truePath], node, childPaths)
                    : this.processStatement(stmt.vTrueBody, [truePath], node, childPaths);
                results.push(...trueResults);
            } else {
                results.push(truePath);
            }
            
            // False branch
            const nextIdFalse = ++this.pathIdCounter;
            if (this.maxPaths && nextIdFalse > this.maxPaths) {
                this.truncated = true;
                break;
            }
            const falsePath: PathState = {
                id: nextIdFalse,
                conditions: [...path.conditions, { original: condOrig, resolved: condResolved, mustBeTrue: false }],
                requires: [...path.requires],
                terminated: false
            };
            if (stmt.vFalseBody) {
                const falseResults = stmt.vFalseBody instanceof Block || stmt.vFalseBody instanceof UncheckedBlock
                    ? this.walkBlock(stmt.vFalseBody, [falsePath], node, childPaths)
                    : this.processStatement(stmt.vFalseBody, [falsePath], node, childPaths);
                results.push(...falseResults);
            } else {
                results.push(falsePath);
            }
        }
        
        return results;
    }

    private checkRequire(stmt: Statement, paths: PathState[]): PathState[] {
        const calls = (stmt as any).getChildrenByType?.(FunctionCall) || [];
        for (const call of calls) {
            const expr = call.vExpression;
            if (expr instanceof Identifier && (expr.name === 'require' || expr.name === 'assert')) {
                if (call.vArguments.length > 0) {
                    const cond = call.vArguments[0] as Expression;
                    const condOrig = this.safeToSource(cond);
                    const condResolved = this.resolveExpr(cond);
                    
                    for (const p of paths) {
                        if (!p.terminated) {
                            p.requires.push({ original: condOrig, resolved: condResolved, mustBeTrue: true });
                        }
                    }
                }
            }
        }
        return paths;
    }

    private checkInternalCalls(stmt: Statement, paths: PathState[], node: CallTree, childPaths: Map<number, PathState[]>): PathState[] {
        const calls = (stmt as any).getChildrenByType?.(FunctionCall) || [];
        
        for (const call of calls) {
            for (const child of node.children) {
                if (child.fnCall instanceof ModifierInvocation) continue;
                if (child.fnCall.id === call.id && childPaths.has(child.nodeId)) {
                    const cPaths = childPaths.get(child.nodeId)!;
                    const merged: PathState[] = [];
                    
                    for (const p of paths) {
                        if (p.terminated) { merged.push(p); continue; }
                        for (const cp of cPaths) {
                            if (cp.result === 'revert') continue;
                            const nextId = ++this.pathIdCounter;
                            if (this.maxPaths && nextId > this.maxPaths) {
                                this.truncated = true;
                                continue;
                            }
                            merged.push({
                                id: nextId,
                                conditions: [...p.conditions, ...cp.conditions],
                                requires: [...p.requires, ...cp.requires],
                                terminated: false
                            });
                        }
                    }
                    
                    if (merged.length > 0) paths = merged;
                }
            }
        }
        
        return paths;
    }

    private resolveExpr(expr: Expression): string {
        if (expr instanceof Literal) return expr.value || '0';
        
        if (expr instanceof Identifier) {
            const name = expr.name;
            if (this.paramMap.has(name)) return this.paramMap.get(name)!;
            // State variables - no prefix needed, context makes it clear
            return name;
        }
        
        if (expr instanceof MemberAccess) {
            const base = expr.vExpression;
            if (base instanceof Identifier && ['msg', 'block', 'tx'].includes(base.name)) {
                return `${base.name}.${expr.memberName}`;
            }
            return `${this.resolveExpr(base)}.${expr.memberName}`;
        }
        
        if (expr instanceof IndexAccess) {
            const base = this.resolveExpr(expr.vBaseExpression);
            const idx = expr.vIndexExpression ? this.resolveExpr(expr.vIndexExpression) : '0';
            return `${base}[${idx}]`;
        }
        
        if (expr instanceof BinaryOperation) {
            const left = this.resolveExpr(expr.vLeftExpression as Expression);
            const right = this.resolveExpr(expr.vRightExpression as Expression);
            return `(${left} ${expr.operator} ${right})`;
        }
        
        if (expr instanceof UnaryOperation) {
            const sub = this.resolveExpr(expr.vSubExpression as Expression);
            return expr.prefix ? `${expr.operator}${sub}` : `${sub}${expr.operator}`;
        }
        
        if (expr instanceof FunctionCall && expr.kind === FunctionCallKind.TypeConversion && expr.vArguments.length > 0) {
            return this.resolveExpr(expr.vArguments[0] as Expression);
        }
        
        return this.safeToSource(expr);
    }

    private safeToSource(node: any): string {
        try { return toSource(node); } catch { return String(node); }
    }
}

// ==================== Path Simplification ====================

function simplifyPaths(paths: EnumeratedPath[]): string[] {
    if (paths.length === 0) return [];

    // Extract unique branches
    const branches = new Map<string, boolean>();
    for (const p of paths) {
        for (const c of p.conditions) {
            branches.set(c.resolved, true);
        }
    }

    // Find minimum covering set (greedy)
    const needToCover = new Set<string>();
    for (const key of branches.keys()) {
        needToCover.add(`T:${key}`);
        needToCover.add(`F:${key}`);
    }

    const selected: EnumeratedPath[] = [];
    const covered = new Set<string>();

    while (covered.size < needToCover.size) {
        let bestPath: EnumeratedPath | null = null;
        let bestNewCoverage = 0;

        for (const path of paths) {
            if (selected.includes(path)) continue;

            let newCoverage = 0;
            for (const c of path.conditions) {
                const key = c.mustBeTrue ? `T:${c.resolved}` : `F:${c.resolved}`;
                if (needToCover.has(key) && !covered.has(key)) newCoverage++;
            }

            if (newCoverage > bestNewCoverage) {
                bestNewCoverage = newCoverage;
                bestPath = path;
            }
        }

        if (!bestPath || bestNewCoverage === 0) break;

        selected.push(bestPath);
        for (const c of bestPath.conditions) {
            covered.add(c.mustBeTrue ? `T:${c.resolved}` : `F:${c.resolved}`);
        }
    }

    if (selected.length === 0) selected.push(paths[0]);

    // Format as strings - include both conditions and external call requires
    return selected.map(p => {
        const conds = p.conditions.map(c => {
            const clean = c.resolved.replace(/storage\./g, '').replace(/^\((.+)\)$/, '$1');
            return c.mustBeTrue ? clean : negateCond(clean);
        });
        
        // Add external call requires (detect by pattern: has dot and parentheses)
        // Filter out SafeCast overflow checks (noise)
        const extCalls = p.requires
            .filter(r => r.resolved.includes('.') && r.resolved.includes('('))
            .filter(r => !isOverflowCheck(r.resolved))
            .map(r => r.mustBeTrue ? r.resolved : `!${r.resolved}`);
        
        const allConds = [...conds, ...extCalls];
        return allConds.join(' && ') || 'true';
    });
}

// Detect SafeCast overflow guards like (x <= type(uint128).max)
function isOverflowCheck(s: string): boolean {
    return /<=\s*type\(u?int\d+\)\.max/.test(s);
}

function negateCond(cond: string): string {
    if (cond.startsWith('!')) return cond.slice(1);
    if (cond.includes('==')) return cond.replace('==', '!=');
    if (cond.includes('!=')) return cond.replace('!=', '==');
    if (cond.includes('>=')) return cond.replace('>=', '<');
    if (cond.includes('<=')) return cond.replace('<=', '>');
    if (cond.includes('>') && !cond.includes('>=')) return cond.replace('>', '<=');
    if (cond.includes('<') && !cond.includes('<=')) return cond.replace('<', '>=');
    return `!(${cond})`;
}
