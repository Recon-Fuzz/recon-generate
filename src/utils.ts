import * as fs from 'fs/promises';
import * as path from 'path';
import {
    ASTNode, ContractDefinition, Assignment,
    ASTReader,
    ASTWriter,
    DataLocation,
    DefaultASTWriterMapping,
    FunctionCall,
    FunctionDefinition,
    FunctionKind,
    FunctionStateMutability,
    Identifier,
    IndexAccess,
    LatestCompilerVersion,
    MemberAccess,
    PrettyFormatter,
    SourceUnit,
    VariableDeclaration,
    EventDefinition,
    ErrorDefinition,
} from 'solc-typed-ast';
import sLoc from 'src-location';
import { CallType } from './types';

export async function fileExists(p: string): Promise<boolean> {
    try {
        await fs.access(p);
        return true;
    } catch {
        return false;
    }
}

export function getFoundryConfigPath(workspaceRoot: string, override?: string): string {
    const config = override || 'foundry.toml';
    return path.isAbsolute(config) ? config : path.join(workspaceRoot, config);
}

export async function findOutputDirectory(workspaceRoot: string, foundryConfigPath: string): Promise<string> {
    try {
        const configContent = await fs.readFile(foundryConfigPath, 'utf8');
        const match = configContent.match(/out\s*=\s*["'](.+?)["']/);
        if (match) {
            const outPath = match[1];
            return path.join(path.dirname(foundryConfigPath), outPath);
        }
    } catch {
        // ignore, use defaults
    }
    return path.join(path.dirname(foundryConfigPath), 'out');
}

export async function findSrcDirectory(workspaceRoot: string, foundryConfigPath: string): Promise<string> {
    try {
        const configContent = await fs.readFile(foundryConfigPath, 'utf8');
        const match = configContent.match(/src\s*=\s*["'](.+?)["']/);
        if (match) {
            return match[1];
        }
    } catch {
        // ignore
    }
    return 'src';
}

export async function getTestFolder(foundryRoot: string): Promise<string> {
    const testPaths = [
        'test',
        'tests',
        'src/tests',
        'src/test',
        'contracts/tests',
        'contracts/test'
    ];

    for (const testPath of testPaths) {
        if (await fileExists(path.join(foundryRoot, testPath))) {
            return testPath;
        }
    }

    return 'test';
}

export function stripAnsiCodes(text: string): string {
    return text.replace(/\x1B\[[0-9;]*[a-zA-Z]/g, '');
}

export function getEnvPath(): string {
    return process.env.PATH || '';
}


export const getLines = (content: string, src: string) => {
    let en = getIndex(content, parseInt(src.split(':')[0]) + parseInt(src.split(':')[1]));
    let { line: start } = sLoc.indexToLocation(content, getIndex(content, parseInt(src.split(':')[0])), true);
    let { line: end } = sLoc.indexToLocation(content, en, true);
    return { start, end };
}

export const getSource = (content: string, src: string) => {
    let en = getIndex(content, parseInt(src.split(':')[0]) + parseInt(src.split(':')[1]));
    return content.slice(getIndex(content, parseInt(src.split(':')[0])), en);
}

export const getIndex = (content: string, index: number) => {
    const sourceBytes = (new TextEncoder).encode(content);
    return new TextDecoder().decode(sourceBytes.slice(0, index)).length;
}

export function highLevelCallWithOptions(fnCall: FunctionCall, noStatic = false): boolean {
    if (
        !(fnCall.vExpression instanceof MemberAccess) ||
        !(fnCall.vExpression.vExpression instanceof MemberAccess)
    )
        return false;
    const ref = fnCall.vExpression?.vExpression.vReferencedDeclaration;
    if (!(ref instanceof FunctionDefinition)) return false;
    if (noStatic) {
        if (
            ref.stateMutability === FunctionStateMutability.Pure ||
            ref.stateMutability === FunctionStateMutability.View ||
            ref.stateMutability === FunctionStateMutability.Constant
        ) {
            return false;
        }
    }

    if (fnCall.vExpression.vExpression.vExpression.typeString.startsWith('type(library ')) {
        if (!ref.vReturnParameters || ref.vReturnParameters?.vParameters.length === 0) return false;
        for (const inFnCall of ref.getChildrenByType(FunctionCall)) {
            if (highLevelCall(inFnCall, noStatic)) return true;
            if (highLevelCallWithOptions(inFnCall, noStatic)) return true;
        }
    }
    return (
        fnCall.vExpression.vExpression.vExpression.typeString.startsWith('contract ') ||
        fnCall.vExpression.vExpression.typeString === 'address'
    );
}

export function highLevelCall(fnCall: FunctionCall, noStatic = false): boolean {
    if (!(fnCall.vExpression instanceof MemberAccess)) return false;
    const ref = fnCall.vExpression.vReferencedDeclaration;
    if (!(ref instanceof FunctionDefinition)) return false;
    if (noStatic) {
        if (
            ref.stateMutability === FunctionStateMutability.Pure ||
            ref.stateMutability === FunctionStateMutability.View ||
            ref.stateMutability === FunctionStateMutability.Constant
        ) {
            return false;
        }
    }

    if (fnCall.vExpression.vExpression.typeString.startsWith('type(library ')) {
        if (!ref.vReturnParameters || ref.vReturnParameters?.vParameters.length === 0) return false;
        for (const inFnCall of ref.getChildrenByType(FunctionCall)) {
            if (highLevelCall(inFnCall, noStatic)) return true;
            if (highLevelCallWithOptions(inFnCall, noStatic)) return true;
        }
    }
    return (
        fnCall.vExpression.vExpression.typeString.startsWith('contract ') ||
        fnCall.vExpression?.vExpression?.typeString === 'address'
    );
}

export function lowLevelCallWithOptions(fnCall: FunctionCall): boolean {
    return (
        fnCall.vExpression instanceof MemberAccess &&
        fnCall.vExpression.vExpression instanceof MemberAccess &&
        fnCall.vExpression.vExpression.memberName === 'call'
    );
}

export function lowLevelCall(fnCall: FunctionCall): boolean {
    if (fnCall.vExpression instanceof MemberAccess && fnCall.vExpression.memberName === 'call') {
        return true;
    } else if (lowLevelCallWithOptions(fnCall)) {
        return true;
    }
    return false;
}

export function lowLevelStaticCall(fnCall: FunctionCall): boolean {
    if (
        fnCall.vExpression instanceof MemberAccess &&
        fnCall.vExpression.memberName === 'staticcall'
    ) {
        return true;
    } else if (
        fnCall.vExpression instanceof FunctionCall &&
        fnCall.vExpression.vExpression instanceof MemberAccess &&
        fnCall.vExpression.vExpression.memberName === 'staticcall'
    ) {
        return true;
    }
    return false;
}

export function lowLevelDelegateCall(fnCall: FunctionCall): boolean {
    if (
        fnCall.vExpression instanceof MemberAccess &&
        fnCall.vExpression.memberName === 'delegatecall'
    ) {
        return true;
    } else if (
        fnCall.vExpression instanceof FunctionCall &&
        fnCall.vExpression.vExpression instanceof MemberAccess &&
        fnCall.vExpression.vExpression.memberName === 'delegatecall'
    ) {
        return true;
    }
    return false;
}

export function lowLevelSend(fnCall: FunctionCall): boolean {
    if (fnCall.vExpression instanceof MemberAccess && fnCall.vExpression.memberName === 'send') {
        return true;
    } else if (
        fnCall.vExpression instanceof FunctionCall &&
        fnCall.vExpression.vExpression instanceof MemberAccess &&
        fnCall.vExpression.vExpression.memberName === 'send'
    ) {
        return true;
    }
    return false;
}

export function lowLevelTransfer(fnCall: FunctionCall): boolean {
    if (fnCall.vExpression instanceof MemberAccess && fnCall.vExpression.memberName === 'transfer') {
        return true;
    } else if (
        fnCall.vExpression instanceof FunctionCall &&
        fnCall.vExpression.vExpression instanceof MemberAccess &&
        fnCall.vExpression.vExpression.memberName === 'transfer'
    ) {
        return true;
    }
    return false;
}

export function isStateVarAssignment(node: Assignment): boolean {
    const decl = getStateVarAssignment(node);
    if (!decl) return false;
    return decl && (decl.stateVariable || decl.storageLocation === DataLocation.Storage);
}

export function getStateVarAssignment(node: Assignment): VariableDeclaration | null {
    const decl = getDeepRef(node.vLeftHandSide);
    if (!(decl instanceof VariableDeclaration)) return null;
    return decl;
}

export function getDeepRef(node: ASTNode): ASTNode | undefined {
    if (node instanceof Identifier) {
        return node.vReferencedDeclaration;
    } else if (node instanceof IndexAccess) {
        return getDeepRef(node.vBaseExpression);
    } else if (node instanceof MemberAccess) {
        return getDeepRef(node.vExpression);
    } else {
        return undefined;
    }
}

export function getDefinitions(
    contract: ContractDefinition,
    kind: string,
    inclusion = true
): ASTNode[] {
    const visited = new Set<ContractDefinition>();

    const gather = (c: ContractDefinition): ASTNode[] => {
        if (visited.has(c)) {
            return [];
        }
        visited.add(c);

        const own = inclusion ? ((c as any)[kind] as ASTNode[] | undefined) : [];
        const defs: ASTNode[] = [...(own || [])];

        for (const base of c.vLinearizedBaseContracts) {
            if (base === c) {
                continue;
            }
            for (const def of gather(base)) {
                if (!defs.includes(def)) {
                    defs.push(def);
                }
            }
        }

        return defs;
    };

    return gather(contract);
}

export function toSource(node: ASTNode, version?: string) {
    const formatter = new PrettyFormatter(4, 0);
    const writer = new ASTWriter(
        DefaultASTWriterMapping,
        formatter,
        version ? version : LatestCompilerVersion
    );
    return writer.write(node);
}

export function getCallType(fnCall: FunctionCall): CallType {
    if (highLevelCall(fnCall)) {
        return CallType.HighLevel;
    } else if (lowLevelCall(fnCall)) {
        return CallType.LowLevel;
    }
    return CallType.Internal;
}

export const getFunctionName = (fnDef: FunctionDefinition): string => {
    if (fnDef.name) {
        return fnDef.name;
    }
    if (fnDef.isConstructor || fnDef.kind === FunctionKind.Constructor) {
        return 'constructor';
    }
    if (fnDef.kind === FunctionKind.Fallback) {
        return 'fallback';
    }
    if (fnDef.kind === FunctionKind.Receive) {
        return 'receive';
    }
    return 'Unknown';
};

export const signatureEquals = (a: FunctionDefinition, b: FunctionDefinition) => {
    if (!a.name || !b.name) return false;
    if (a.name !== b.name) return false;
    if (
        a.vParameters.vParameters.map((x) => x.type).join(',') !==
        b.vParameters.vParameters.map((x) => x.type).join(',')
    )
        return false;
    if (a.visibility !== b.visibility) return false;
    return a.stateMutability === b.stateMutability;
};

export function getSignature(definition: FunctionDefinition | EventDefinition | ErrorDefinition): string {
    let name;
    if (definition instanceof FunctionDefinition) {
        if (definition.kind === FunctionKind.Constructor) {
            name = 'constructor';
        } else if (definition.kind === FunctionKind.Fallback) {
            name = 'fallback';
        } else if (definition.kind === FunctionKind.Receive) {
            name = 'receive';
        } else {
            name = definition.name;
        }
    } else {
        name = definition.name;
    }

    const paramTypes = definition.vParameters.vParameters.map(param => param.typeString).join(',');
    return `${name}(${paramTypes})`;
} 

export function getEnclosingContract(node: ASTNode): ContractDefinition | undefined {
    let cur: ASTNode | undefined = node;
    while (cur) {
        if (cur instanceof FunctionDefinition && cur.vScope instanceof ContractDefinition) {
            return cur.vScope as ContractDefinition;
        }
        cur = cur.parent;
    }
    return undefined;
}

export function resolveOverride(root: ContractDefinition, signature: string): FunctionDefinition | undefined {
    for (const ctr of forwardLinearization(root)) {
        const match = ctr.vFunctions.find(fn => getSignature(fn) === signature);
        if (match) return match;
    }
    return undefined;
}


export function idToContract(root: ContractDefinition, id: number): ContractDefinition | undefined {
    try {
        return root.requiredContext.locate(id) as ContractDefinition;
    } catch {
        return undefined;
    }
}

// Build forward (source-order) linearized list: root, then direct bases left->right, then their bases recursively without duplicates.
export function forwardLinearization(root: ContractDefinition): ContractDefinition[] {
    // Solidity compiler provides the C3 linearized order in `linearizedBaseContracts`.
    // We rely on that order directly; it already starts with `root` and follows the
    // resolution order used for `super`.
    const ids = root.linearizedBaseContracts;
    const contracts: ContractDefinition[] = [];
    for (const id of ids) {
        const ctr = idToContract(root, id);
        if (ctr) contracts.push(ctr);
    }
    return contracts;
} 

/**
 * Resolve the `super` call according to Solidity's C3 linearisation of the root
 * contract. `current` is the contract whose code contains the `super` call.
 */
export function resolveSuper(
    root: ContractDefinition,
    current: ContractDefinition,
    signature: string
): FunctionDefinition | undefined {
    // Linearised list of contract IDs for `root` (e.g. [D, B, C, A])
    const linearContracts = forwardLinearization(root);

    // Find index of the current contract
    const idx = linearContracts.findIndex(c => c.id === current.id);
    if (idx === -1) return undefined;

    // Search forward for first contract implementing the function
    for (let i = idx + 1; i < linearContracts.length; i++) {
        const cand = linearContracts[i].vFunctions.find(
            fn => getSignature(fn) === signature
        );
        if (cand) return cand;
    }
    return undefined;
}

/**
 * Result from loading build info
 */
export interface BuildInfoResult {
    sourceUnits: SourceUnit[];
    buildOutput: any;  // Raw build output for ABI extraction
}

/**
 * Parse build output and return source units.
 * This is the core parsing logic used by both loadLatestBuildInfo and loadBuildInfoFromFile.
 *
 * @param buildOutput - The raw build output object
 * @param skipPatterns - Optional array of patterns to skip (e.g., ['test/', 'script/'])
 * @returns Array of SourceUnit objects
 */
export const parseBuildOutput = (
    buildOutput: any,
    skipPatterns: string[] = [],
): SourceUnit[] => {
    const filteredAstData: any = { ...buildOutput };
    if (filteredAstData.sources) {
        const validSources: any = {};
        for (const [key, content] of Object.entries(filteredAstData.sources as any)) {
            // Skip sources matching any of the skip patterns
            if (skipPatterns.length > 0) {
                const shouldSkip = skipPatterns.some(pattern => key.includes(pattern));
                if (shouldSkip) {
                    continue;
                }
            }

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

/**
 * Load build info from a specific file path.
 *
 * @param buildInfoPath - Path to the build-info JSON file
 * @param skipPatterns - Optional array of patterns to skip (e.g., ['test/', 'script/'])
 * @returns Object containing sourceUnits and raw buildOutput
 */
export const loadBuildInfoFromFile = async (
    buildInfoPath: string,
    skipPatterns: string[] = [],
): Promise<BuildInfoResult> => {
    const fileContent = await fs.readFile(buildInfoPath, 'utf-8');
    const buildInfo = JSON.parse(fileContent);
    const buildOutput = buildInfo.output ?? buildInfo;

    if (!buildOutput) {
        throw new Error(`Build-info file ${buildInfoPath} is missing output data.`);
    }

    const sourceUnits = parseBuildOutput(buildOutput, skipPatterns);
    return { sourceUnits, buildOutput };
};

/**
 * Load the latest build info from a Foundry project.
 *
 * @param foundryRoot - The root directory of the Foundry project
 * @param outputDir - The output directory relative to foundryRoot (default: 'out')
 * @param skipPatterns - Optional array of patterns to skip (e.g., ['test/', 'script/'])
 * @returns Object containing sourceUnits and raw buildOutput
 */
export const loadLatestBuildInfo = async (
    foundryRoot: string,
    outputDir: string = 'out',
    skipPatterns: string[] = [],
): Promise<BuildInfoResult> => {
    const outDir = path.join(foundryRoot, outputDir);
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
    return loadBuildInfoFromFile(latestFile, skipPatterns);
};