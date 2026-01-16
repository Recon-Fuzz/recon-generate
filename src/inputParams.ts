
import { FunctionDefinitionParams, InputParamsMap, ParamDefinition } from './types';
import {
    ASTWriter,
    ContractDefinition,
    DefaultASTWriterMapping,
    FunctionDefinition,
    LatestCompilerVersion,
    PrettyFormatter,
    SourceUnit
} from 'solc-typed-ast';
import { processContract, signatureFromFnDef } from './processor';


export function buildInputParamsMap(
    sourceUnits: SourceUnit[],
    adminFunctions: FunctionDefinitionParams[],
    constructors: FunctionDefinitionParams[],
    otherFunctions: FunctionDefinitionParams[],
): InputParamsMap {

    const formatter = new PrettyFormatter(4, 0);

    for (const source of sourceUnits) {        
        const pragmas = source.vPragmaDirectives;
        const solidityPragma = pragmas.find(p => p.vIdentifier === 'solidity');
        const compilerVersion = solidityPragma ? solidityPragma.vValue : LatestCompilerVersion;
        const writer = new ASTWriter(DefaultASTWriterMapping, formatter, compilerVersion);

        const contracts = source.getChildrenByType(ContractDefinition);

        for (const contract of contracts) {
            if (contract.kind === 'interface') continue;

            const allowedFunctions = adminFunctions.filter(fn => fn.contractName === contract.name);
            constructors.filter(fn => fn.contractName === contract.name).forEach(fn => allowedFunctions.push(fn));
            otherFunctions.filter(fn => fn.contractName === contract.name).forEach(fn => allowedFunctions.push(fn));
            if (allowedFunctions.length === 0) continue;

            const processed = processContract(contract);
            const recs = processed['vFunctions'] || [];
            if (recs.length === 0) {
                continue;
            }
            for (const rec of recs) {
                const sig = signatureFromFnDef(rec.ast as FunctionDefinition);
                const match = allowedFunctions.find(fn => fn.sig === sig);
                if (match) {
                    const code = writer.write(rec.ast);
                    match.ast = rec.ast;
                    match.code = code;
                }
            }
        }
    }

    const data: InputParamsMap = {
        version: '0.0.1',
        contracts: {},
    };
    
    if (adminFunctions.length > 0) {
        adminFunctions.forEach(fn => {
            if (!fn.code) return;
            data.contracts[fn.contractName] ||= {
                struct_params: {},
                input_params: {},
                functions_code: {},
            };
            const contractData = data.contracts[fn.contractName];
            contractData.functions_code[fn.sig] = fn.code;
            fn.abi.inputs.forEach(input => {
                const key = inputKey(input);
                if (input.type === 'tuple') recursiveStructHandler(input, contractData.struct_params);
                contractData.input_params[key] ||= { dependent_function_signatures: [], labels: [] };
                contractData.input_params[key].dependent_function_signatures.push(fn.sig);
            });
        });
    }

    if (constructors.length > 0) {
        constructors.forEach(fn => {
            if (!fn.code) return;
            data.contracts[fn.contractName] ||= {
                struct_params: {},
                input_params: {},
                functions_code: {},
            };
            const contractData = data.contracts[fn.contractName];
            contractData.functions_code[fn.sig] = fn.code;
            fn.abi.inputs.forEach(input => {
                const key = inputKey(input);
                if (input.type === 'tuple') recursiveStructHandler(input, contractData.struct_params);
                contractData.input_params[key] ||= { dependent_function_signatures: [], labels: [] };
                contractData.input_params[key].dependent_function_signatures.push(fn.sig);
            });
        });
    }

    if (otherFunctions.length > 0) {
        otherFunctions.forEach(fn => {
            if (!fn.code) return;
            data.contracts[fn.contractName] ||= {
                struct_params: {},
                input_params: {},
                functions_code: {},
            };
            const contractData = data.contracts[fn.contractName];
            contractData.functions_code[fn.sig] = fn.code;
            fn.abi.inputs.forEach(input => {
                const key = inputKey(input);
                if (input.type === 'tuple') recursiveStructHandler(input, contractData.struct_params);
                contractData.input_params[key] ||= { dependent_function_signatures: [], labels: [] };
                contractData.input_params[key].dependent_function_signatures.push(fn.sig);
            });
        });
    }

    return data;
}

function inputKey(param: ParamDefinition): string {
    if (param.type === 'tuple') {
        return `${param.internalType.replace(/^struct\s+/, '')} ${param.name}`;
    }
    return `${param.type} ${param.name}`;
}

function recursiveStructHandler(struct: ParamDefinition, struct_params: Record<string, string[]>) {
    const key = inputKey(struct);
    const childVars = struct.components.map(c => inputKey(c));
    struct_params[key] = childVars;
    for (const comp of struct.components) {
        if (comp.type === 'tuple') {
            recursiveStructHandler(comp, struct_params);
        }
    }
}
