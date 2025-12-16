import { exec } from 'child_process';
import * as fs from 'fs/promises';
import * as path from 'path';
import {
    ASTReader,
    ContractDefinition,
    FunctionCall,
    FunctionDefinition,
    FunctionKind,
    FunctionStateMutability,
    FunctionVisibility,
    SourceUnit,
} from 'solc-typed-ast';
import { buildCoverageMap } from './processor';
import { CallType } from './types';
import { getCallType, getDefinitions, getEnvPath } from './utils';

const isSetupName = (name?: string): boolean => {
    if (!name) return false;
    return name.toLowerCase() === 'setup';
};

const stripDataLocation = (raw: string): string => {
    if (!raw) return '';
    const noLocation = raw
        .replace(/\s+(storage|memory|calldata)(\s+pointer)?/g, '')
        .replace(/\s+pointer/g, '');
    const noPrefix = noLocation
        .replace(/^struct\s+/, '')
        .replace(/^enum\s+/, '')
        .replace(/^contract\s+/, '')
        .trim();
    return noPrefix;
};

const signatureFromFnDef = (fnDef: FunctionDefinition): string => {
    const params = fnDef.vParameters.vParameters
        .map((p) => stripDataLocation(p.typeString ?? ''))
        .join(',');
    const name = fnDef.name
        || (fnDef.kind === FunctionKind.Constructor
            ? 'constructor'
            : fnDef.kind === FunctionKind.Fallback
                ? 'fallback'
                : fnDef.kind === FunctionKind.Receive
                    ? 'receive'
                    : '');
    return `${name}(${params})`;
};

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

const shouldIncludeFunction = (fnDef: FunctionDefinition): boolean => {
    if (!fnDef.implemented) return false;
    if (isSetupName(fnDef.name)) return false;
    if (fnDef.kind !== FunctionKind.Function) return false;
    if (
        fnDef.visibility !== FunctionVisibility.External &&
        fnDef.visibility !== FunctionVisibility.Public
    ) {
        return false;
    }
    if (
        fnDef.stateMutability === FunctionStateMutability.View ||
        fnDef.stateMutability === FunctionStateMutability.Pure
    ) {
        return false;
    }
    return true;
};

const addFunction = (map: Map<string, Set<string>>, contractName: string, fnDef: FunctionDefinition) => {
    const sig = signatureFromFnDef(fnDef);
    if (!sig) return;
    const existing = map.get(contractName) ?? new Set<string>();
    existing.add(sig);
    map.set(contractName, existing);
};

const collectContractFunctions = (
    sourceUnits: SourceUnit[],
    cryticName: string
): Map<string, Set<string>> => {
    const functionsByContract = new Map<string, Set<string>>();
    const contracts: ContractDefinition[] = [];

    for (const unit of sourceUnits) {
        for (const contract of unit.getChildrenByType(ContractDefinition)) {
            if (contract.name === cryticName) {
                contracts.push(contract);
            }
        }
    }

    if (contracts.length === 0) {
        throw new Error(`Contract ${cryticName} not found in build output.`);
    }
    const contract = contracts[0];

    const allFunctions = getDefinitions(
        contract,
        'vFunctions',
        true
      ).reverse() as FunctionDefinition[];

    for (const fnDef of allFunctions) {
        if (!shouldIncludeFunction(fnDef)) {
            continue;
        }
        addFunction(functionsByContract, contract.name, fnDef);

        for (const call of fnDef.getChildrenByType(FunctionCall)) {
            const callType = getCallType(call);
            if (callType === CallType.Internal) {
                continue;
            }

            const ref = (call.vExpression as any).vReferencedDeclaration ?? (call as any).vReferencedDeclaration;
            if (!(ref instanceof FunctionDefinition)) {
                continue;
            }
            const targetContract = ref.getClosestParentByType(ContractDefinition);
            if (!targetContract) {
                continue;
            }
            if (
                ref.stateMutability === FunctionStateMutability.View ||
                ref.stateMutability === FunctionStateMutability.Pure
            ) {
                continue;
            }
            if (
                ref.kind === FunctionKind.Constructor ||
                ref.kind === FunctionKind.Fallback ||
                ref.kind === FunctionKind.Receive
            ) {
                continue;
            }
            addFunction(functionsByContract, targetContract.name, ref);
        }
    }

    return functionsByContract;
};

export const runCoverage = async (
    foundryRoot: string,
    foundryConfigPath: string,
    cryticName: string,
    suiteNameSnake?: string,
): Promise<void> => {
    const outDir = path.join(foundryRoot, '.recon', 'out');
    const buildCmd = `forge build --contracts ${cryticName} --build-info --out .recon/out`.replace(/\s+/g, ' ').trim();
    await runCmd(buildCmd, foundryRoot);

    const sourceUnits = await loadLatestSourceUnits(foundryRoot);
    if (!sourceUnits || sourceUnits.length === 0) {
        throw new Error('No source units were produced from the Crytic build; cannot generate coverage.');
    }

    const contractFunctions = collectContractFunctions(sourceUnits, cryticName);
    if (contractFunctions.size === 0) {
        throw new Error('No eligible functions found to include in coverage.');
    }

    const coverage = await buildCoverageMap(sourceUnits, foundryRoot, contractFunctions);
    const coverageName = suiteNameSnake ? `recon-${suiteNameSnake}-coverage.json` : 'recon-coverage.json';
    const coveragePath = path.join(foundryRoot, coverageName);
    await fs.writeFile(coveragePath, JSON.stringify(coverage, null, 2));
    console.log(`[recon-generate] Wrote coverage file to ${coveragePath}`);
};
