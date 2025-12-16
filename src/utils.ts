import * as fs from 'fs/promises';
import * as path from 'path';
import {
    ASTNode, ContractDefinition, Assignment,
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
    VariableDeclaration,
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