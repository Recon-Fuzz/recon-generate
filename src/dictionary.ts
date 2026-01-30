import * as fs from 'fs/promises';
import {
    ASTReader,
    ContractDefinition,
    ContractKind,
    SourceUnit,
    VariableDeclaration,
    FunctionCall,
    FunctionCallKind,
    FunctionDefinition,
    FunctionKind,
    Identifier,
    MemberAccess,
} from 'solc-typed-ast';
import { getDefinitions } from './utils';

interface ConstructorParam {
    name: string;
    type: string;
}

interface ContractInfo {
    constructor: ConstructorParam[];
    state_variables: {
        [variableName: string]: string;
    };
}

interface FileContracts {
    [contractName: string]: ContractInfo;
}

interface DictionaryOutput {
    [filePath: string]: FileContracts;
}

interface BuildInfoData {
    sourceUnits: SourceUnit[];
}

/**
 * Load build-info from a JSON file
 */
const loadBuildInfo = async (buildInfoPath: string): Promise<BuildInfoData> => {
    const fileContent = await fs.readFile(buildInfoPath, 'utf-8');
    const buildInfo = JSON.parse(fileContent);
    const buildOutput = buildInfo.output ?? buildInfo;

    if (!buildOutput) {
        throw new Error(`Build-info file ${buildInfoPath} is missing output data.`);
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
    const sourceUnits = reader.read(filteredAstData);

    return { sourceUnits };
};

/**
 * Check if a type string represents an address, contract, or interface type
 */
const isRelevantType = (typeString: string): boolean => {
    return (
        typeString === 'address' ||
        typeString === 'address payable' ||
        typeString.startsWith('contract ') ||
        typeString.startsWith('interface ')
    );
};

/**
 * Extract the type name from a typeString
 * e.g., "contract IHub" -> "IHub", "address" -> "address"
 */
const extractTypeName = (typeString: string): string => {
    if (typeString.startsWith('contract ')) {
        return typeString.slice('contract '.length);
    }
    if (typeString.startsWith('interface ')) {
        return typeString.slice('interface '.length);
    }
    return typeString;
};

/**
 * Get state variable map by ID for a contract (including inherited)
 */
const getStateVarMap = (contract: ContractDefinition): Map<number, VariableDeclaration> => {
    const stateVars = getDefinitions(contract, 'vStateVariables', true) as VariableDeclaration[];
    const varMap = new Map<number, VariableDeclaration>();
    for (const stateVar of stateVars) {
        varMap.set(stateVar.id, stateVar);
    }
    return varMap;
};

/**
 * Check if an expression references a state variable and return the variable name
 */
const getReferencedStateVar = (
    node: Identifier | MemberAccess,
    stateVarIds: Map<number, VariableDeclaration>
): string | null => {
    const ref = node.vReferencedDeclaration;
    if (ref instanceof VariableDeclaration && stateVarIds.has(ref.id)) {
        return ref.name;
    }
    return null;
};

/**
 * Extract the casted type name from a type conversion call
 * e.g., IERC20(token) -> "IERC20"
 */
const getCastedTypeName = (call: FunctionCall): string | null => {
    if (call.kind !== FunctionCallKind.TypeConversion) {
        return null;
    }

    const expr = call.vExpression;
    if (expr instanceof Identifier) {
        const ref = expr.vReferencedDeclaration;
        if (ref instanceof ContractDefinition) {
            return ref.name;
        }
    }

    return null;
};

/**
 * Collect state variables that are address, contract, or interface types
 */
const collectRelevantStateVars = (
    stateVars: VariableDeclaration[]
): Map<string, string> => {
    const vars = new Map<string, string>();

    for (const stateVar of stateVars) {
        const typeString = stateVar.typeString;
        if (typeString && isRelevantType(typeString)) {
            const typeName = extractTypeName(typeString);
            vars.set(stateVar.name, typeName);
        }
    }

    return vars;
};

/**
 * Get constructor parameters for a contract
 */
const getConstructorParams = (contract: ContractDefinition): ConstructorParam[] => {
    const functions = getDefinitions(contract, 'vFunctions', true) as FunctionDefinition[];
    const constructor = functions.find(fn => fn.kind === FunctionKind.Constructor);

    if (!constructor) {
        return [];
    }

    return constructor.vParameters.vParameters.map(param => ({
        name: param.name,
        type: extractTypeName(param.typeString),
    }));
};

/**
 * Find all state variable casts in a contract
 * e.g., IFoo(stateVar) or Foo(stateVar)
 */
const findStateVarCasts = (
    contract: ContractDefinition,
    stateVarMap: Map<number, VariableDeclaration>
): Map<string, string> => {
    const casts = new Map<string, string>();

    for (const call of contract.getChildrenByType(FunctionCall)) {
        const castedType = getCastedTypeName(call);
        if (!castedType) continue;

        for (const arg of call.vArguments) {
            let stateVarName: string | null = null;

            if (arg instanceof Identifier) {
                stateVarName = getReferencedStateVar(arg, stateVarMap);
            } else if (arg instanceof MemberAccess) {
                stateVarName = getReferencedStateVar(arg, stateVarMap);
            }

            if (stateVarName) {
                if (!casts.has(stateVarName)) {
                    casts.set(stateVarName, castedType);
                }
            }
        }
    }

    return casts;
};

/**
 * Run the dictionary command
 */
export const runDictionary = async (
    buildInfoPath: string,
    options: {
        outputPath?: string;
        json?: boolean;
        srcPrefix?: string;
    } = {},
): Promise<DictionaryOutput> => {
    const log = options.json ? () => {} : console.log.bind(console);
    const srcPrefix = options.srcPrefix ?? 'src/';

    log(`[recon-generate] Loading build-info from ${buildInfoPath}`);

    const { sourceUnits } = await loadBuildInfo(buildInfoPath);
    if (!sourceUnits || sourceUnits.length === 0) {
        throw new Error('No source units were produced from the build-info; cannot generate dictionary.');
    }

    log(`[recon-generate] Found ${sourceUnits.length} source units`);

    const output: DictionaryOutput = {};

    for (const unit of sourceUnits) {
        const filePath = unit.absolutePath;

        if (!filePath.startsWith(srcPrefix)) {
            continue;
        }

        for (const contract of unit.getChildrenByType(ContractDefinition)) {
            // Skip interfaces, libraries, and abstract contracts
            if (contract.kind !== ContractKind.Contract) {
                continue;
            }
            if (contract.abstract) {
                continue;
            }

            // Get all state variables including inherited ones
            const stateVars = getDefinitions(contract, 'vStateVariables', true) as VariableDeclaration[];
            const stateVarMap = getStateVarMap(contract);

            // 1. Get constructor parameters
            const constructorParams = getConstructorParams(contract);

            // 2. Collect state variables that are address/contract/interface types
            const declaredVars = collectRelevantStateVars(stateVars);

            // 3. Find all casts of state variables to contract/interface types
            const casts = findStateVarCasts(contract, stateVarMap);

            // Merge: casts override declared types
            const mergedVars: { [key: string]: string } = {};

            for (const [varName, typeName] of declaredVars) {
                mergedVars[varName] = typeName;
            }

            for (const [varName, castedType] of casts) {
                mergedVars[varName] = castedType;
            }

            // Include all implemented contracts
            if (!output[filePath]) {
                output[filePath] = {};
            }
            output[filePath][contract.name] = {
                constructor: constructorParams,
                state_variables: mergedVars,
            };
        }
    }

    const jsonOutput = JSON.stringify(output, null, 2);

    if (options.json) {
        console.log(jsonOutput);
    }

    if (options.outputPath || !options.json) {
        const dictPath = options.outputPath || 'recon-dictionary.json';
        await fs.writeFile(dictPath, jsonOutput);
        log(`[recon-generate] Wrote dictionary file to ${dictPath}`);
    }

    return output;
};
